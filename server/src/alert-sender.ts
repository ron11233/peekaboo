import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { listenForAlerts } from './alerts/alert-listener.js';
import { AlertSenderService } from './alerts/alert-sender.service.js';
import { readAlertSettings } from './alerts/alert-settings.js';
import { EmailSender } from './alerts/email-sender.js';
import { FakeInboxEmailSender } from './alerts/fake-inbox-email-sender.js';
import { SesEmailSender } from './alerts/ses-email-sender.js';
import { DatabaseModule } from './database/database-module.js';

const settings = readAlertSettings(process.env);
const { email } = settings;
const emailSender =
  email.sender === 'ses'
    ? new SesEmailSender(email.fromAddress, email.region, email.endpoint)
    : new FakeInboxEmailSender(email.fakeInboxUrl);

@Module({
  imports: [DatabaseModule],
  providers: [AlertSenderService, { provide: EmailSender, useValue: emailSender }],
})
class AlertSenderModule {}

// No HTTP server: a round of sending at startup, on each notification and on the backup timer, each
// followed by the age of the oldest unsent Alert for the operator alarms.
const app = await NestFactory.createApplicationContext(AlertSenderModule);
const logger = new Logger('AlertSender');
const sender = app.get(AlertSenderService);

// On SIGTERM the current Alert is finished and the sender exits.
const stopping = new AbortController();
process.on('SIGTERM', () => stopping.abort());
process.on('SIGINT', () => stopping.abort());

// A wake during a round is remembered, so that another round follows.
let pending = false;
let resume: (() => void) | undefined;
const wake = () => {
  pending = true;
  resume?.();
};
stopping.signal.addEventListener('abort', wake);

const timer = setInterval(wake, settings.backupIntervalSeconds * 1000);
const listening = listenForAlerts(wake, stopping.signal);

logger.log('Alert sender started');
logger.log(email.sender === 'ses' ? `Sending through Amazon SES in ${email.region}` : 'Sending to the fake inbox');
if (settings.paused) logger.warn('Alert sending is paused (ALERT_SENDING_PAUSED): Alerts wait unsent');
while (!stopping.signal.aborted) {
  if (!pending) await new Promise<void>((resolve) => (resume = resolve));
  pending = false;
  if (!settings.paused) {
    try {
      await sender.sendRound(stopping.signal, settings.retryDelaysSeconds);
    } catch (error) {
      // For example the database is down. The next notification or the timer tries again.
      logger.error(`Round failed: ${error instanceof Error ? error.stack : error}`);
    }
  }
  // After each round, and while paused too, so that the unsent-Alert alarm sees a value at least as
  // often as the backup timer runs.
  await sender.printOldestUnsent();
}
clearInterval(timer);
await listening;
await app.close();

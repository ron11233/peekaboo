import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { EmailSender, SEND_TIMEOUT_MS, type Email } from './email-sender.js';

// Sends each email through the Amazon SES API. Credentials come from the AWS SDK's usual sources.
export class SesEmailSender extends EmailSender {
  private readonly client: SESClient;

  constructor(
    private readonly from: string,
    region: string,
    endpoint?: string,
  ) {
    super();
    // No retries inside the SDK: any error counts as one attempt, and the Alert sender retries later.
    this.client = new SESClient({ region, endpoint, maxAttempts: 1 });
  }

  async send(email: Email): Promise<void> {
    const content = (data: string) => ({ Data: data, Charset: 'UTF-8' });
    await this.client.send(
      new SendEmailCommand({
        Source: this.from,
        Destination: { ToAddresses: [email.to] },
        Message: {
          Subject: content(email.subject),
          Body: { Html: content(email.html), Text: content(email.text) },
        },
      }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
  }
}

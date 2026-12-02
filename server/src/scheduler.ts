import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { SchedulerService } from './scheduler/scheduler.service.js';

// Wakes at the start of each minute and runs the scheduler. A second after the minute begins, so that
// the database clock has surely reached it too.
const app = await NestFactory.createApplicationContext(SchedulerModule);
const logger = new Logger('Scheduler');
const scheduler = app.get(SchedulerService);

// On SIGTERM the current batch is finished and the scheduler exits.
const stopping = new AbortController();
process.on('SIGTERM', () => stopping.abort());
process.on('SIGINT', () => stopping.abort());

const untilNextMinute = () => 60_000 - (Date.now() % 60_000) + 1000;
const sleep = (ms: number) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    stopping.signal.addEventListener('abort', () => (clearTimeout(timer), resolve(undefined)), { once: true });
  });

logger.log('Scheduler started');
while (!stopping.signal.aborted) {
  await sleep(untilNextMinute());
  if (stopping.signal.aborted) break;
  try {
    await scheduler.runOnce(stopping.signal);
  } catch (error) {
    // For example the database is down. The next minute tries again.
    logger.error(`Run failed: ${error instanceof Error ? error.stack : error}`);
  }
}
await app.close();

import { Logger, Module, type Provider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from '../database/database-module.js';
import { runWorkerLoop } from '../queue/worker-loop.js';
import { Watch } from '../watches/watch.entity.js';
import { CHECK_RETRY_DELAYS, readCheckRetryDelays } from './check-retry-settings.js';
import { CheckQueuesModule } from './check-queues.module.js';
import { type BrowserCheckQueue, type PlainCheckQueue, ScheduledCheckQueue } from './check-queues.js';
import { ScheduledCheckService } from './scheduled-check.service.js';
import { readSecondLookDelay, SECOND_LOOK_DELAY } from './second-look-settings.js';

// Takes the jobs of one queue of scheduled Checks, one at a time, until it is told to stop. No HTTP
// server. `reading` provides CHECK_READING: how this worker reads pages.
export async function runCheckWorker(
  Queue: typeof PlainCheckQueue | typeof BrowserCheckQueue,
  reading: Provider[],
  logger: Logger,
) {
  @Module({
    imports: [DatabaseModule, TypeOrmModule.forFeature([Watch]), CheckQueuesModule.register(Queue)],
    providers: [
      ...reading,
      ScheduledCheckService,
      { provide: ScheduledCheckQueue, useExisting: Queue },
      { provide: SECOND_LOOK_DELAY, useValue: readSecondLookDelay(process.env) },
      { provide: CHECK_RETRY_DELAYS, useValue: readCheckRetryDelays(process.env) },
    ],
  })
  class CheckWorkerModule {}

  const app = await NestFactory.createApplicationContext(CheckWorkerModule);
  const checks = app.get(ScheduledCheckService);
  await runWorkerLoop(app.get(Queue), (body) => checks.handle(body), logger);
  await app.close();
}

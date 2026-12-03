import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from './database/database-module.js';
import { CHECK_RETRY_DELAYS, readCheckRetryDelays } from './plain-check/check-retry-settings.js';
import { PlainCheckQueue } from './plain-check/plain-check-queue.js';
import { PlainCheckQueueModule } from './plain-check/plain-check-queue.module.js';
import { PlainCheckService } from './plain-check/plain-check.service.js';
import { readSecondLookDelay, SECOND_LOOK_DELAY } from './plain-check/second-look-settings.js';
import { runWorkerLoop } from './queue/worker-loop.js';
import { Watch } from './watches/watch.entity.js';

@Module({
  imports: [DatabaseModule, TypeOrmModule.forFeature([Watch]), PlainCheckQueueModule.register()],
  providers: [
    PlainCheckService,
    { provide: SECOND_LOOK_DELAY, useValue: readSecondLookDelay(process.env) },
    { provide: CHECK_RETRY_DELAYS, useValue: readCheckRetryDelays(process.env) },
  ],
})
class CheckWorkerModule {}

// No HTTP server: takes plain-check jobs one at a time.
const app = await NestFactory.createApplicationContext(CheckWorkerModule);
const plainCheck = app.get(PlainCheckService);
await runWorkerLoop(app.get(PlainCheckQueue), (body) => plainCheck.handle(body), new Logger('CheckWorker'));
await app.close();

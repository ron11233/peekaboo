import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from './database/database-module.js';
import { BrowserPageReader } from './first-check/browser-page-reader.js';
import { browserRestartProvider } from './first-check/browser-restart-settings.js';
import { FirstCheckQueue } from './first-check/first-check-queue.js';
import { FirstCheckQueueModule } from './first-check/first-check-queue.module.js';
import { FirstCheckService } from './first-check/first-check.service.js';
import { runWorkerLoop } from './queue/worker-loop.js';
import { Watch } from './watches/watch.entity.js';

@Module({
  imports: [DatabaseModule, TypeOrmModule.forFeature([Watch]), FirstCheckQueueModule.register()],
  providers: [FirstCheckService, BrowserPageReader, browserRestartProvider()],
})
class WorkerModule {}

// No HTTP server: the worker only takes jobs from the queue, one at a time.
const app = await NestFactory.createApplicationContext(WorkerModule);
const firstCheck = app.get(FirstCheckService);
await runWorkerLoop(app.get(FirstCheckQueue), (body) => firstCheck.handle(body), new Logger('Worker'));
await app.close();

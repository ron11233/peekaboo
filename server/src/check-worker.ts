import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from './database/database-module.js';
import { PlainCheckQueue } from './plain-check/plain-check-queue.js';
import { PlainCheckQueueModule } from './plain-check/plain-check-queue.module.js';
import { PlainCheckService } from './plain-check/plain-check.service.js';
import { runWorkerLoop } from './queue/worker-loop.js';
import { Watch } from './watches/watch.entity.js';

@Module({
  imports: [DatabaseModule, TypeOrmModule.forFeature([Watch]), PlainCheckQueueModule.register()],
  providers: [PlainCheckService],
})
class CheckWorkerModule {}

// No HTTP server: takes plain-check jobs one at a time.
const app = await NestFactory.createApplicationContext(CheckWorkerModule);
const plainCheck = app.get(PlainCheckService);
await runWorkerLoop(app.get(PlainCheckQueue), (body) => plainCheck.handle(body), new Logger('CheckWorker'));
await app.close();

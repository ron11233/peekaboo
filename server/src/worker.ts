import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from './database/database-module.js';
import { FirstCheckQueue } from './first-check/first-check-queue.js';
import { FirstCheckQueueModule } from './first-check/first-check-queue.module.js';
import { FirstCheckService } from './first-check/first-check.service.js';
import { Watch } from './watches/watch.entity.js';

@Module({
  imports: [DatabaseModule, TypeOrmModule.forFeature([Watch]), FirstCheckQueueModule.register()],
  providers: [FirstCheckService],
})
class WorkerModule {}

// No HTTP server: the worker only takes jobs from the queue, one at a time.
const app = await NestFactory.createApplicationContext(WorkerModule);
const logger = new Logger('Worker');
const queue = app.get(FirstCheckQueue);
const firstCheck = app.get(FirstCheckService);

// On SIGTERM the current job is finished and the worker exits.
const stopping = new AbortController();
process.on('SIGTERM', () => stopping.abort());
process.on('SIGINT', () => stopping.abort());

const pause = (ms: number) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    stopping.signal.addEventListener('abort', () => (clearTimeout(timer), resolve(undefined)), { once: true });
  });

logger.log('Worker started');
while (!stopping.signal.aborted) {
  try {
    const job = await queue.receive(stopping.signal);
    if (!job) continue;
    try {
      await firstCheck.handle(job.body);
      await queue.delete(job);
    } catch (error) {
      // Our own error: the job stays and comes back after the visibility timeout.
      logger.error(`Job failed, it will be delivered again: ${error instanceof Error ? error.stack : error}`);
    }
  } catch (error) {
    // The queue cannot be reached, for example while LocalStack restarts. Try again soon.
    if (!stopping.signal.aborted) {
      logger.error(`Cannot read the queue: ${error instanceof Error ? error.message : error}`);
      await pause(2000);
    }
  }
}
await app.close();

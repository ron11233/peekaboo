import { Logger, Module, type ModuleMetadata, type Provider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseModule } from '../database/database-module.js';
import { runWorkerLoop } from '../queue/worker-loop.js';
import { JobQueues, JobQueuesModule, type QueueName } from './job-queues.js';
import { JobWorkerService, WORKER_QUEUE } from './job-worker.service.js';

// Starts a worker of one pool: it takes the messages of one queue, one at a time, until it is told to
// stop. No HTTP server. `providers` must provide TASK_HANDLERS, the handlers of the pool's tasks.
export async function runJobWorker(
  queue: QueueName,
  setup: { imports?: ModuleMetadata['imports']; providers: Provider[] },
  logger: Logger,
) {
  @Module({
    imports: [DatabaseModule, JobQueuesModule.register(queue), ...(setup.imports ?? [])],
    providers: [...setup.providers, JobWorkerService, { provide: WORKER_QUEUE, useValue: queue }],
  })
  class JobWorkerModule {}

  const app = await NestFactory.createApplicationContext(JobWorkerModule);
  const worker = app.get(JobWorkerService);
  await runWorkerLoop(app.get(JobQueues).get(queue)!, (body) => worker.handle(body), logger);
  await app.close();
}

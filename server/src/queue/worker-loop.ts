import { Logger } from '@nestjs/common';
import type { Job, SqsQueue } from './sqs-queue.js';

// Takes jobs from the queue one at a time until SIGTERM or SIGINT, which finish the current job.
// `handle` returns when the job is done and can be deleted. It throws on our own errors, so that the
// job stays on the queue and comes back after the visibility timeout. The queue counts the deliveries
// and moves a job that used them all to its dead-letter queue.
export async function runWorkerLoop(queue: SqsQueue, handle: (body: string) => Promise<void>, logger: Logger) {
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
      const job: Job | undefined = await queue.receive(stopping.signal);
      if (!job) continue;
      try {
        await handle(job.body);
        await queue.delete(job);
      } catch (error) {
        logger.error(`Job failed and was not deleted: ${error instanceof Error ? error.stack : error}`);
      }
    } catch (error) {
      // The queue cannot be reached, for example while LocalStack restarts. Try again soon.
      if (!stopping.signal.aborted) {
        logger.error(`Cannot read the queue: ${error instanceof Error ? error.message : error}`);
        await pause(2000);
      }
    }
  }
}

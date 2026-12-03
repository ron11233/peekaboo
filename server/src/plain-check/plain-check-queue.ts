import { Inject, Injectable } from '@nestjs/common';
import { readQueueSettings } from '../queue/queue-settings.js';
import type { QueueSettings } from '../queue/queue-settings.js';
import { SqsQueue } from '../queue/sqs-queue.js';

export const PLAIN_CHECK_SETTINGS = 'PLAIN_CHECK_SETTINGS';
export const readPlainCheckSettings = (env: NodeJS.ProcessEnv) => readQueueSettings(env, 'PLAIN_CHECK_QUEUE_URL');

// The plain-check queue: one job per due Watch, and one more for a second look. `dueAt` is the due
// time as the database wrote it, with microseconds, and comes back unchanged.
export interface PlainCheckJob {
  watchId: string;
  dueAt: string;
  secondLook?: true;
}

@Injectable()
export class PlainCheckQueue extends SqsQueue {
  constructor(@Inject(PLAIN_CHECK_SETTINGS) settings: QueueSettings) {
    super(settings, 5);
  }

  send(job: PlainCheckJob, delaySeconds?: number): Promise<void> {
    return this.sendBody(JSON.stringify(job), delaySeconds);
  }
}

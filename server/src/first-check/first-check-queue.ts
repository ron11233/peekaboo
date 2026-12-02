import { Inject, Injectable } from '@nestjs/common';
import type { QueueSettings } from '../queue/queue-settings.js';
import { SqsQueue } from '../queue/sqs-queue.js';

export const FIRST_CHECK_SETTINGS = 'FIRST_CHECK_SETTINGS';

// The first-check queue: one job per new Watch, {"watchId": "<uuid>"}.
@Injectable()
export class FirstCheckQueue extends SqsQueue {
  constructor(@Inject(FIRST_CHECK_SETTINGS) settings: QueueSettings) {
    super(settings);
  }

  send(watchId: string): Promise<void> {
    return this.sendBody(JSON.stringify({ watchId }));
  }
}

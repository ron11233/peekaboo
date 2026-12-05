import { SqsQueue } from '../queue/sqs-queue.js';
import type { QueueSettings } from '../queue/queue-settings.js';

// One job per due Watch, and one more for a second look. `dueAt` is the due time as the database
// wrote it, with microseconds, and comes back unchanged.
export interface ScheduledCheckJob {
  watchId: string;
  dueAt: string;
  secondLook?: true;
}

// A queue of scheduled Checks. There is one for each reading method.
export class ScheduledCheckQueue extends SqsQueue {
  constructor(settings: QueueSettings) {
    super(settings, 5);
  }

  send(job: ScheduledCheckJob, delaySeconds?: number): Promise<void> {
    return this.sendBody(JSON.stringify(job), delaySeconds);
  }
}

export class PlainCheckQueue extends ScheduledCheckQueue {
  static readonly urlSetting = 'PLAIN_CHECK_QUEUE_URL';
}

export class BrowserCheckQueue extends ScheduledCheckQueue {
  static readonly urlSetting = 'BROWSER_CHECK_QUEUE_URL';
}

import { DynamicModule, Module } from '@nestjs/common';
import { readQueueSettings } from '../queue/queue-settings.js';
import { SqsQueue } from '../queue/sqs-queue.js';
import type { JobMessage } from './job-message.js';

// Each queue feeds one pool of workers. A job names its queue; the queue's workers have the handlers
// of its tasks. `longPollSeconds` is short for queues whose workers restart often (see SqsQueue).
export const QUEUES = {
  'first-check': { urlSetting: 'FIRST_CHECK_QUEUE_URL', longPollSeconds: 20 },
  'plain-check': { urlSetting: 'PLAIN_CHECK_QUEUE_URL', longPollSeconds: 5 },
  'browser-check': { urlSetting: 'BROWSER_CHECK_QUEUE_URL', longPollSeconds: 5 },
} as const;
export type QueueName = keyof typeof QUEUES;
export const isQueueName = (name: string): name is QueueName => Object.hasOwn(QUEUES, name);

// One SQS queue of job executions.
export class JobQueue extends SqsQueue {
  constructor(
    readonly name: QueueName,
    settings: ReturnType<typeof readQueueSettings>,
  ) {
    super(settings, QUEUES[name].longPollSeconds);
  }

  // With a delay (whole seconds, at most 900), the message can be received only that much later.
  send(message: JobMessage, delaySeconds?: number): Promise<void> {
    return this.sendBody(JSON.stringify(message), delaySeconds);
  }
}

// The queues a process uses, by name.
export class JobQueues {
  constructor(private readonly queues: Map<QueueName, JobQueue>) {}

  get names(): QueueName[] {
    return [...this.queues.keys()];
  }

  get(name: string): JobQueue | undefined {
    return isQueueName(name) ? this.queues.get(name) : undefined;
  }
}

// Refuses to start without valid settings for each queue asked for.
@Module({})
export class JobQueuesModule {
  static register(...names: QueueName[]): DynamicModule {
    return {
      module: JobQueuesModule,
      providers: [
        {
          provide: JobQueues,
          useFactory: () =>
            new JobQueues(
              new Map(names.map((name) => [name, new JobQueue(name, readQueueSettings(process.env, QUEUES[name].urlSetting))])),
            ),
        },
      ],
      exports: [JobQueues],
    };
  }
}

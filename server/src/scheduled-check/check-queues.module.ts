import { DynamicModule, Module } from '@nestjs/common';
import { readQueueSettings } from '../queue/queue-settings.js';
import type { BrowserCheckQueue, PlainCheckQueue } from './check-queues.js';

// Used by the scheduler, which queues jobs, and the check workers, which take them. Refuses to start
// without valid settings for each queue asked for.
@Module({})
export class CheckQueuesModule {
  static register(...queues: (typeof PlainCheckQueue | typeof BrowserCheckQueue)[]): DynamicModule {
    return {
      module: CheckQueuesModule,
      providers: queues.map((Queue) => {
        const settings = readQueueSettings(process.env, Queue.urlSetting);
        return { provide: Queue, useFactory: () => new Queue(settings) };
      }),
      exports: queues,
    };
  }
}

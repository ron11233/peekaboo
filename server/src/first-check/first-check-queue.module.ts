import { DynamicModule, Module } from '@nestjs/common';
import { FIRST_CHECK_SETTINGS, FirstCheckQueue } from './first-check-queue.js';
import { readFirstCheckSettings } from './first-check-settings.js';

// Used by the API, which queues jobs, and the worker, which takes them. Refuses to start without
// valid settings.
@Module({})
export class FirstCheckQueueModule {
  static register(): DynamicModule {
    return {
      module: FirstCheckQueueModule,
      providers: [
        { provide: FIRST_CHECK_SETTINGS, useValue: readFirstCheckSettings(process.env) },
        FirstCheckQueue,
      ],
      exports: [FirstCheckQueue],
    };
  }
}

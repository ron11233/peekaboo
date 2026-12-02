import { DynamicModule, Module } from '@nestjs/common';
import { PLAIN_CHECK_SETTINGS, PlainCheckQueue, readPlainCheckSettings } from './plain-check-queue.js';

// Used by the scheduler, which queues jobs, and the check worker, which takes them. Refuses to
// start without valid settings.
@Module({})
export class PlainCheckQueueModule {
  static register(): DynamicModule {
    return {
      module: PlainCheckQueueModule,
      providers: [{ provide: PLAIN_CHECK_SETTINGS, useValue: readPlainCheckSettings(process.env) }, PlainCheckQueue],
      exports: [PlainCheckQueue],
    };
  }
}

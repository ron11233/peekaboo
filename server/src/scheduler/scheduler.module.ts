import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database-module.js';
import { JobQueuesModule } from '../jobs/job-queues.js';
import { WatchHousekeeping } from '../watches/watch-housekeeping.js';
import { HOUSEKEEPING } from './cleanup.js';
import { SchedulerService } from './scheduler.service.js';

// The scheduler sends to every queue.
@Module({
  imports: [DatabaseModule, JobQueuesModule.register('first-check', 'plain-check', 'browser-check')],
  providers: [
    SchedulerService,
    WatchHousekeeping,
    { provide: HOUSEKEEPING, inject: [WatchHousekeeping], useFactory: (watches: WatchHousekeeping) => [watches] },
  ],
})
export class SchedulerModule {}

import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database-module.js';
import { CheckQueuesModule } from '../scheduled-check/check-queues.module.js';
import { BrowserCheckQueue, PlainCheckQueue } from '../scheduled-check/check-queues.js';
import { SchedulerService } from './scheduler.service.js';

@Module({
  imports: [DatabaseModule, CheckQueuesModule.register(PlainCheckQueue, BrowserCheckQueue)],
  providers: [SchedulerService],
})
export class SchedulerModule {}

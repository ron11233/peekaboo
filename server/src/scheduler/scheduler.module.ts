import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database-module.js';
import { PlainCheckQueueModule } from '../plain-check/plain-check-queue.module.js';
import { SchedulerService } from './scheduler.service.js';

@Module({
  imports: [DatabaseModule, PlainCheckQueueModule.register()],
  providers: [SchedulerService],
})
export class SchedulerModule {}

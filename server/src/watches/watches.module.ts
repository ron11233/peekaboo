import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JobQueuesModule } from '../jobs/job-queues.js';
import { JobsService } from '../jobs/jobs.service.js';
import { WatchesController } from './watches.controller.js';
import { WatchesService } from './watches.service.js';
import { WatchCreation } from './watch-creation.entity.js';
import { Watch } from './watch.entity.js';

@Module({
  imports: [TypeOrmModule.forFeature([Watch, WatchCreation]), JobQueuesModule.register('first-check')],
  controllers: [WatchesController],
  providers: [WatchesService, JobsService],
})
export class WatchesModule {}

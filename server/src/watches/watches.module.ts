import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FirstCheckQueueModule } from '../first-check/first-check-queue.module.js';
import { WatchesController } from './watches.controller.js';
import { WatchesService } from './watches.service.js';
import { WatchCreation } from './watch-creation.entity.js';
import { Watch } from './watch.entity.js';

@Module({
  imports: [TypeOrmModule.forFeature([Watch, WatchCreation]), FirstCheckQueueModule.register()],
  controllers: [WatchesController],
  providers: [WatchesService],
})
export class WatchesModule {}

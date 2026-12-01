import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WatchesController } from './watches.controller.js';
import { WatchesService } from './watches.service.js';
import { Watch } from './watch.entity.js';

@Module({
  imports: [TypeOrmModule.forFeature([Watch])],
  controllers: [WatchesController],
  providers: [WatchesService],
})
export class WatchesModule {}

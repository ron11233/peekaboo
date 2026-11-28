import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseOptions } from './database/database-options.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [TypeOrmModule.forRootAsync({ useFactory: databaseOptions }), HealthModule],
})
export class AppModule {}

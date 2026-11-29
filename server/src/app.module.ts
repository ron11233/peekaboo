import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseOptions } from './database/database-options.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      // Never gives up: the database may return at any time. The API starts only once it is
      // connected, so that code running at startup can use the database.
      useFactory: () => ({ ...databaseOptions(), retryAttempts: Infinity }),
    }),
    HealthModule,
  ],
})
export class AppModule {}

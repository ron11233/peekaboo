import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseConnection } from './database/database-connection.js';
import { databaseOptions } from './database/database-options.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      // DatabaseConnection connects, so that the API listens while the database is unreachable.
      useFactory: () => ({ ...databaseOptions(), manualInitialization: true }),
    }),
    HealthModule,
  ],
  providers: [DatabaseConnection],
})
export class AppModule {}

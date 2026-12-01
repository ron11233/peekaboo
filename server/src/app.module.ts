import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module.js';
import { databaseOptions } from './database/database-options.js';
import { HealthModule } from './health/health.module.js';
import { InvalidJsonFilter } from './invalid-json.filter.js';
import { WatchesModule } from './watches/watches.module.js';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      // Never gives up: the database may return at any time. The API starts only once it is
      // connected, so that code running at startup can use the database.
      useFactory: () => ({ ...databaseOptions(), retryAttempts: Infinity }),
    }),
    HealthModule,
    AuthModule.register(),
    WatchesModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: InvalidJsonFilter }],
})
export class AppModule {}

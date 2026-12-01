import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthModule } from './auth/auth.module.js';
import { DatabaseModule } from './database/database-module.js';
import { HealthModule } from './health/health.module.js';
import { InvalidJsonFilter } from './invalid-json.filter.js';
import { WatchesModule } from './watches/watches.module.js';

@Module({
  imports: [DatabaseModule, HealthModule, AuthModule.register(), WatchesModule],
  providers: [{ provide: APP_FILTER, useClass: InvalidJsonFilter }],
})
export class AppModule {}

import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseOptions } from './database-options.js';

// Shared by the API and the worker. Never gives up: the database may return at any time. The
// process starts only once it is connected, so that code running at startup can use the database.
export const DatabaseModule = TypeOrmModule.forRootAsync({
  useFactory: () => ({ ...databaseOptions(), retryAttempts: Infinity }),
});

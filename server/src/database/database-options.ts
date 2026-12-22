import { join } from 'node:path';
import type { DataSourceOptions } from 'typeorm';
import { Alert } from '../alerts/alert.entity.js';
import { RefreshToken } from '../auth/refresh-token.entity.js';
import { JobExecution } from '../jobs/job-execution.entity.js';
import { Job } from '../jobs/job.entity.js';
import { SchedulerRun } from '../scheduler/scheduler-run.entity.js';
import { User } from '../users/user.entity.js';
import { Change } from '../watches/change.entity.js';
import { Check } from '../watches/check.entity.js';
import { WatchCreation } from '../watches/watch-creation.entity.js';
import { Watch } from '../watches/watch.entity.js';
import { readDatabaseSettings } from './database-settings.js';

// Shared by every process of the service and the TypeORM command line.
export function databaseOptions(): DataSourceOptions {
  return {
    type: 'postgres',
    ...readDatabaseSettings(process.env),
    // An attempt that gets no answer fails, so that it can be retried.
    connectTimeoutMS: 10_000,
    // The database ends a transaction that stays idle this long, so that a frozen or stuck process
    // cannot keep its row locks.
    extra: { idle_in_transaction_session_timeout: 30_000 },
    entities: [User, RefreshToken, Watch, WatchCreation, Check, Change, Alert, SchedulerRun, Job, JobExecution],
    migrations: [join(import.meta.dirname, '../migrations/*.js')],
    // The schema changes only through migrations.
    synchronize: false,
    // UUIDs come from gen_random_uuid(), which is built into PostgreSQL.
    uuidExtension: 'pgcrypto',
    installExtensions: false,
  };
}

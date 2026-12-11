import pg from 'pg';
import { readDatabaseSettings } from './database/database-settings.js';

// The health check of the services with no port (infra/env/services.tf): opens a new connection
// with the password the task started with, and exits 0 if it works, 1 if not. Connections already
// open survive a password change, so only a new one shows that RDS has changed it; ECS then
// replaces the task, and the new task reads the new password. The reason is printed, never a value.
const { host, port, username, password, database, ssl } = readDatabaseSettings(process.env);
const client = new pg.Client({ host, port, user: username, password, database, ssl, connectionTimeoutMillis: 5_000 });
try {
  await client.connect();
  await client.query('select 1');
  await client.end();
} catch (error) {
  console.error(`Database check failed: ${(error as Error).message}`);
  process.exit(1);
}

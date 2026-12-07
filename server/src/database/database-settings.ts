import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The certificates of RDS, which the production image downloads (server/Dockerfile).
const RDS_CERTIFICATES = join(import.meta.dirname, '../../rds-global-bundle.pem');

// Reads the database settings. An error names the setting but never shows a value,
// so that passwords stay out of the logs.
export function readDatabaseSettings(env: NodeJS.ProcessEnv) {
  const required = (name: string): string => {
    const value = env[name];
    if (!value?.trim()) {
      throw new Error(`Setting ${name} is missing`);
    }
    return value;
  };

  const port = (name: string): number => {
    const value = required(name);
    const number = Number(value);
    if (!/^\d+$/.test(value) || number < 1 || number > 65535) {
      throw new Error(`Setting ${name} must be a port number from 1 to 65535`);
    }
    return number;
  };

  // Unset: no SSL, as locally. `verify`: SSL, with the server's certificate checked against the
  // RDS certificates, as in the cloud.
  const ssl = (name: string) => {
    const value = env[name];
    if (value === undefined) {
      return false;
    }
    if (value !== 'verify') {
      throw new Error(`Setting ${name} must be "verify" or unset`);
    }
    return { ca: readFileSync(RDS_CERTIFICATES, 'utf8'), rejectUnauthorized: true };
  };

  return {
    host: required('DATABASE_HOST'),
    port: port('DATABASE_PORT'),
    username: required('DATABASE_USER'),
    password: required('DATABASE_PASSWORD'),
    database: required('DATABASE_NAME'),
    ssl: ssl('DATABASE_SSL'),
  };
}

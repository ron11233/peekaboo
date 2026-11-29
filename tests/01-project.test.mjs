// The Compose file defines the services of local startup. Nothing is started.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeConfig } from './helpers.mjs';

test('[R6][R23] Compose defines the database, migration and API services', async () => {
  const { services } = await composeConfig();
  for (const name of ['db', 'migrate', 'api']) {
    assert.ok(services[name], `service "${name}" is missing`);
  }
});

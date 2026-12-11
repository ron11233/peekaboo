// The health check of the services with no port (dist/database-check.js, infra/env/services.tf):
// it passes with the database password and fails with an old one, as after RDS changes it. It runs
// in the production image, as on ECS.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cleanup, compose, composeOk, path, preflight } from './helpers.mjs';

const PRODUCTION = path('tests', 'compose.production.yaml');
const files = [path('compose.yaml'), PRODUCTION];

const check = (env = []) =>
  compose(['run', '--rm', '--no-deps', ...env.flatMap((e) => ['-e', e]), 'api', 'node', 'dist/database-check.js'], { files });

before(async () => {
  await preflight();
  await composeOk(['up', '-d', '--wait', 'db'], { files });
  await composeOk(['build', 'api'], { files });
});
after(cleanup);

test('the check passes with the database password', async () => {
  const result = await check();
  assert.equal(result.code, 0, result.output);
});

test('the check fails with an old password, and does not print it', async () => {
  const result = await check(['DATABASE_PASSWORD=old-password-before-rotation']);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /Database check failed/);
  assert.doesNotMatch(result.output, /old-password-before-rotation/);
});

test('the check fails when the database cannot be reached', async () => {
  const result = await check(['DATABASE_HOST=nowhere.invalid']);
  assert.equal(result.code, 1, result.output);
});

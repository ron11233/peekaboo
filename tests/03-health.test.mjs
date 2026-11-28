// GET /health succeeds only when the API can reach the database.
import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import {
  cleanup, compose, composeOk, health, inspect, sleep, sql, up, waitForHealth,
} from './helpers.mjs';

let stack;
let running = false;
const started = () => (stack ??= up().then(() => (running = true)));
after(cleanup);

// Whatever a test did to the database, give the next one a working database.
afterEach(async () => {
  if (!running) return;
  await compose(['unpause', 'db']);
  await compose(['start', 'db']);
  await waitForHealth(200).catch(() => {});
});

const assertDown = (response) => {
  assert.equal(response.status, 503, response.text);
  assert.equal(response.body.status, 'error');
  assert.equal(response.body.details.database.status, 'down');
};

test('[R2][R11] returns 200 and reports the database as up', async () => {
  await started();
  const response = await health();
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.status, 'ok');
  assert.equal(response.body.details.database.status, 'up');
});

test('[R2] returns 503 when the database is stopped', async () => {
  await started();
  await composeOk(['stop', 'db']);
  assertDown(await health());
});

test('[R2] keeps returning 503 for as long as the database is stopped', async () => {
  await started();
  await composeOk(['stop', 'db']);
  for (let attempt = 0; attempt < 5; attempt++) {
    assertDown(await health());
    await sleep(1000);
  }
});

test('[R2] recovers to 200 when the database returns, without restarting the API', async () => {
  await started();
  const before = await inspect('api');
  await composeOk(['stop', 'db']);
  assertDown(await health());
  await composeOk(['start', 'db']);
  await waitForHealth(200);
  const recovered = await inspect('api');
  assert.equal(recovered.State.StartedAt, before.State.StartedAt, 'the API container restarted');
});

test('[R11] a frozen database gives 503 after the 3 second limit, without hanging', async () => {
  await started();
  await composeOk(['pause', 'db']);
  const response = await health();
  assertDown(response);
  assert.ok(response.ms >= 2800, `gave up after ${response.ms} ms, before the 3 second limit`);
  assert.ok(response.ms < 4500, `took ${response.ms} ms, well over the 3 second limit`);
});

test('[R11] a slow database that answers within 3 seconds still gives 200', async () => {
  await started();
  await composeOk(['pause', 'db']);
  const pending = health();
  await sleep(1000);
  await composeOk(['unpause', 'db']);
  const response = await pending;
  assert.equal(response.status, 200, response.text);
  assert.ok(response.ms >= 800, 'the request did not wait for the database');
});

test('[R2][R11] many requests during an outage all get 503, and health recovers afterwards', async () => {
  await started();
  await composeOk(['pause', 'db']);
  const responses = await Promise.all(Array.from({ length: 30 }, health));
  responses.forEach(assertDown);
  await composeOk(['unpause', 'db']);
  await waitForHealth(200, 30_000);
});

test('[R2] the failure response does not reveal the database password', async () => {
  await started();
  const [password] = (await composeOk(['exec', '-T', 'db', 'printenv', 'POSTGRES_PASSWORD'])).stdout
    .trim()
    .split('\n');
  await composeOk(['stop', 'db']);
  const response = await health();
  assertDown(response);
  assert.ok(!response.text.includes(`:${password}@`) && !response.text.includes(`"password"`), response.text);
});

test('[R11] health checks only the connection, not the tables', async () => {
  await started();
  await sql('alter table users rename to users_hidden');
  try {
    assert.equal((await health()).status, 200);
  } finally {
    await sql('alter table users_hidden rename to users');
  }
});

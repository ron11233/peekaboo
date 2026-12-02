// Creation limits (ticket #11): POST /watches refuses a User who has 20 Pending or Active Watches,
// or who made 10 creations in the last hour. Same stack as the first Check tests. States are set with
// SQL (Watches and creation-log rows); everything that is tested goes through the HTTP API.
// The tests fix the log table: watch_creations (id with a default, user_id, watch_id, created_at).
//
// R1  20 Pending or Active Watches are allowed and the 21st gets 429 watch_limit_reached; a Broken
//     Watch does not count, and deleting a Watch frees a slot
// R2  the 11th creation within an hour gets 429 creation_rate_limited, even after all Watches were
//     deleted; rows 59 minutes old still count, rows older than an hour do not and are removed
// R3  simultaneous requests cannot pass a limit: 15 Watches and 10 requests give 5 successes; a fresh
//     User and 20 requests give 10 successes
// R4  each refusal is {reason, message}, the message names its limit, and the hourly one wins when
//     both limits apply
// R5  one User at a limit does not affect another User
// R6  a refused request leaves no Watch, no log row and no job; invalid input is not counted
// R7  when the first Check cannot be queued, the 500 is unchanged and the Watch and its log row are
//     both gone, so that the attempt is not charged
// R8  every created Watch has one log row with its id; the log table cascades with the User and does
//     not depend on the Watch; it has an index on (user_id, created_at)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { assertStatus, byUser, request } from './auth-helpers.mjs';
import { cleanup, composeOk, inspect, sql, waitFor } from './helpers.mjs';
import {
  closeQueueClient, newSession as signInNew, queueCounts, setPage, startFirstCheckStack, html, waitForQueueEmpty,
  watchRow, withShop,
} from './first-check-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());
after(async () => {
  closeQueueClient();
  await cleanup();
});

const newSession = async () => {
  await started();
  return signInNew();
};
const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

let page;
const pageAddress = async () => (page ??= await setPage(html('<div id="t">19.99</div>'))).address;

const create = async (session, address) =>
  request('POST', '/watches', {
    body: { pageAddress: address ?? (await pageAddress()), selector: '#t', alternativeSelectors: [] },
    headers: bearer(session),
  });
const remove = (session, id) => request('DELETE', `/watches/${id}`, { headers: bearer(session) });

// Watches and log rows made with SQL, so that a test does not have to spend its own limits.
const seedWatches = (session, count, status = 'pending') =>
  sql(`insert into watches (user_id, page_address, selector, alternative_selectors, status)
       select ${literal(session.userId)}, 'http://fake-shop:8080/seed', '#t', '{}', ${literal(status)}
       from generate_series(1, ${count})`);
const seedLog = (session, count, minutesAgo) =>
  sql(`insert into watch_creations (user_id, watch_id, created_at)
       select ${literal(session.userId)}, gen_random_uuid(), now() - interval '${minutesAgo} minutes'
       from generate_series(1, ${count})`);
const watchCount = async (session) => Number((await sql(`select count(*) from watches where ${byUser(session.userId)}`))[0]);
const logCount = async (session) =>
  Number((await sql(`select count(*) from watch_creations where ${byUser(session.userId)}`))[0]);

function assertRefusal(response, status, reason, what) {
  assertStatus(response, status, what);
  assert.equal(response.body?.reason, reason, `${what}: ${response.text}`);
  assert.equal(typeof response.body.message, 'string', `${what}: no message in ${response.text}`);
  return response.body.message;
}
const assertCreated = (response, what) => {
  assertStatus(response, 201, what);
  return response.body.id;
};
const assertNoJobs = async () => {
  const counts = await queueCounts();
  assert.deepEqual(counts, { waiting: 0, inFlight: 0, delayed: 0 }, 'a job was queued');
};

// R1 -----------------------------------------------------------------------------------------------

test('[R1][R4][R6] 19 Watches allow the 20th, the 21st gets 429 watch_limit_reached naming 20, and nothing is left of it', async () => {
  const session = await newSession();
  await seedWatches(session, 19);
  const id = assertCreated(await create(session), 'the 20th Watch');
  assert.equal(await watchCount(session), 20);
  assert.equal(await logCount(session), 1);
  await waitForQueueEmpty();

  const message = assertRefusal(await create(session), 429, 'watch_limit_reached', 'the 21st Watch');
  assert.match(message, /\b20\b/, `the message does not name the limit: ${message}`);
  assert.equal(await watchCount(session), 20, 'a Watch was added');
  assert.equal(await logCount(session), 1, 'a log row was added');
  assert.ok(await watchRow(id), 'the 20th Watch is gone');
  await assertNoJobs();
});

test('[R1] Pending and Active Watches count, a Broken Watch frees a slot', async () => {
  const session = await newSession();
  await seedWatches(session, 10, 'pending');
  await seedWatches(session, 9, 'active');
  await seedWatches(session, 5, 'broken');
  assert.equal(await watchCount(session), 24, 'set-up');
  // 19 count: one more is allowed, then the limit is reached although 5 Broken Watches exist.
  assertCreated(await create(session), 'the 20th counting Watch');
  assertRefusal(await create(session), 429, 'watch_limit_reached', 'with 20 counting Watches');
  // One of the 20 turns Broken: there is room again.
  await sql(`update watches set status = 'broken' where id = (select id from watches
             where ${byUser(session.userId)} and status = 'active' limit 1)`);
  assertCreated(await create(session), 'after one Watch became Broken');
  assertRefusal(await create(session), 429, 'watch_limit_reached', 'with 20 counting Watches again');
  await waitForQueueEmpty();
});

test('[R1] deleting a Watch frees a slot', async () => {
  const session = await newSession();
  await seedWatches(session, 20);
  assertRefusal(await create(session), 429, 'watch_limit_reached', 'with 20 Watches');
  const [victim] = await sql(`select id from watches where ${byUser(session.userId)} limit 1`);
  assertStatus(await remove(session, victim), 204, 'delete');
  assertCreated(await create(session), 'after a delete');
  assert.equal(await watchCount(session), 20);
  await waitForQueueEmpty();
});

// R2 -----------------------------------------------------------------------------------------------

test('[R2][R4] the 11th creation within an hour gets 429 creation_rate_limited naming 10, even after every Watch was deleted', async () => {
  const session = await newSession();
  const ids = [];
  for (let i = 0; i < 10; i += 1) ids.push(assertCreated(await create(session), `creation ${i + 1}`));
  assert.equal(await logCount(session), 10);
  for (const id of ids) assertStatus(await remove(session, id), 204, 'delete');
  assert.equal(await watchCount(session), 0);
  await waitForQueueEmpty();

  const message = assertRefusal(await create(session), 429, 'creation_rate_limited', 'the 11th creation');
  assert.match(message, /\b10\b/, `the message does not name the limit: ${message}`);
  assert.equal(await watchCount(session), 0, 'a Watch was added');
  assert.equal(await logCount(session), 10, 'the log changed');
  await assertNoJobs();
});

test('[R2] log rows 59 minutes old count; rows older than an hour do not, and are removed by the next creation', async () => {
  const session = await newSession();
  await seedLog(session, 10, 59);
  assertRefusal(await create(session), 429, 'creation_rate_limited', 'with 10 rows from 59 minutes ago');

  await sql(`update watch_creations set created_at = now() - interval '61 minutes' where ${byUser(session.userId)}`);
  const id = assertCreated(await create(session), 'with 10 rows from 61 minutes ago');
  assert.equal(await logCount(session), 1, 'the old rows are still there');
  const [watchId] = await sql(`select watch_id from watch_creations where ${byUser(session.userId)}`);
  assert.equal(watchId, id);
  await waitForQueueEmpty();
});

test('[R2] old rows do not count toward the limit: 9 recent and 30 old rows allow one creation, not two', async () => {
  const session = await newSession();
  await seedLog(session, 30, 120);
  await seedLog(session, 9, 10);
  assertCreated(await create(session), 'the 10th recent creation');
  assertRefusal(await create(session), 429, 'creation_rate_limited', 'the 11th recent creation');
  assert.equal(await logCount(session), 10, 'only the rows of the last hour should remain');
  await waitForQueueEmpty();
});

// R3 -----------------------------------------------------------------------------------------------

test('[R3] with 15 Watches, 10 simultaneous creations give exactly 5 successes and 5 watch_limit_reached', async () => {
  const session = await newSession();
  await seedWatches(session, 15);
  const responses = await Promise.all(Array.from({ length: 10 }, () => create(session)));
  const created = responses.filter((response) => response.status === 201);
  const refused = responses.filter((response) => response.status === 429);
  assert.equal(created.length, 5, responses.map((response) => response.status).join(','));
  assert.equal(refused.length, 5, responses.map((response) => response.status).join(','));
  for (const response of refused) assert.equal(response.body.reason, 'watch_limit_reached');
  assert.equal(await watchCount(session), 20);
  assert.equal(await logCount(session), 5);
  await waitForQueueEmpty();
});

test('[R3] a fresh User with 20 simultaneous creations gets exactly 10 successes and 10 creation_rate_limited', async () => {
  const session = await newSession();
  const responses = await Promise.all(Array.from({ length: 20 }, () => create(session)));
  const created = responses.filter((response) => response.status === 201);
  const refused = responses.filter((response) => response.status === 429);
  assert.equal(created.length, 10, responses.map((response) => response.status).join(','));
  assert.equal(refused.length, 10, responses.map((response) => response.status).join(','));
  for (const response of refused) assert.equal(response.body.reason, 'creation_rate_limited');
  assert.equal(await watchCount(session), 10);
  assert.equal(await logCount(session), 10);
  await waitForQueueEmpty();
});

// R4 -----------------------------------------------------------------------------------------------

test('[R4] when both limits apply, the hourly refusal is reported', async () => {
  const session = await newSession();
  await seedWatches(session, 20);
  await seedLog(session, 10, 5);
  assertRefusal(await create(session), 429, 'creation_rate_limited', 'both limits');
  // With the hourly limit gone, the Watch limit shows.
  await sql(`delete from watch_creations where ${byUser(session.userId)}`);
  assertRefusal(await create(session), 429, 'watch_limit_reached', 'the Watch limit alone');
});

// R5 -----------------------------------------------------------------------------------------------

test('[R5] a User at both limits does not stop another User', async () => {
  const full = await newSession();
  const other = await newSession();
  await seedWatches(full, 20);
  await seedLog(full, 10, 5);
  await seedWatches(other, 3);
  assertRefusal(await create(full), 429, 'creation_rate_limited', 'the User at the limits');
  assertCreated(await create(other), 'the other User');
  assert.equal(await watchCount(other), 4);
  assert.equal(await logCount(other), 1);
  assert.equal(await watchCount(full), 20);
  await waitForQueueEmpty();
});

// R6 -----------------------------------------------------------------------------------------------

test('[R6] invalid input is refused before the limits and is not counted', async () => {
  const session = await newSession();
  const bad = await request('POST', '/watches', {
    body: { pageAddress: 'not an address', selector: '#t', alternativeSelectors: [] },
    headers: bearer(session),
  });
  assertStatus(bad, 400, 'invalid input');
  assert.equal(await logCount(session), 0, 'invalid input was logged');
  assertCreated(await create(session), 'a valid creation');
  assert.equal(await logCount(session), 1);
  await waitForQueueEmpty();
});

test('[R6] a refusal of the hourly limit leaves no job and the page unread', async () => {
  const session = await newSession();
  await seedLog(session, 10, 1);
  const unread = await setPage(html('<div id="t">never read</div>'));
  await waitForQueueEmpty();
  assertRefusal(await create(session, unread.address), 429, 'creation_rate_limited', 'refused');
  assert.equal(await watchCount(session), 0);
  await assertNoJobs();
});

// R7 -----------------------------------------------------------------------------------------------

test('[R7] when the first Check cannot be queued, the 500 is unchanged and the Watch and its log row are gone', async () => {
  const session = await newSession();
  await seedWatches(session, 2);
  await seedLog(session, 3, 10);
  await waitForQueueEmpty();
  await composeOk(['pause', 'localstack'], { files: withShop() });
  try {
    const response = await create(session);
    assertRefusal(response, 500, 'first_check_not_queued', 'create watch');
    assert.equal(await watchCount(session), 2, 'the new Watch is still there');
    assert.equal(await logCount(session), 3, 'the failed attempt was charged');
  } finally {
    await composeOk(['unpause', 'localstack'], { files: withShop() });
  }
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  await waitForQueueEmpty(120_000);
  assert.equal(await watchCount(session), 2);
  // The failed attempt did not use up a creation: 7 more are allowed, the 8th is not.
  for (let i = 0; i < 7; i += 1) assertCreated(await create(session), `creation ${i + 1} after the failure`);
  assertRefusal(await create(session), 429, 'creation_rate_limited', 'the creation after those');
  await waitForQueueEmpty();
});

// R8 -----------------------------------------------------------------------------------------------

test('[R8] a created Watch has one log row with its id and the User\'s id, made now', async () => {
  const session = await newSession();
  const id = assertCreated(await create(session), 'create');
  const rows = await sql(`select watch_id || '|' || user_id || '|' || (created_at > now() - interval '1 minute')
                          from watch_creations where ${byUser(session.userId)}`);
  assert.deepEqual(rows, [`${id}|${session.userId}|true`]);
  // The log does not depend on the Watch.
  assertStatus(await remove(session, id), 204, 'delete');
  assert.equal(await logCount(session), 1, 'deleting the Watch removed its log row');
  await waitForQueueEmpty();
});

test('[R8] deleting a User removes the User\'s log rows and only theirs', async () => {
  const gone = await newSession();
  const kept = await newSession();
  await seedLog(gone, 2, 5);
  await seedLog(kept, 2, 5);
  await sql(`delete from users where id = ${literal(gone.userId)}`);
  assert.equal(Number((await sql(`select count(*) from watch_creations where ${byUser(gone.userId)}`))[0]), 0);
  assert.equal(await logCount(kept), 2);
});

test('[R8] the log has an index on user_id and created_at', async () => {
  await started();
  const definitions = await sql(`select indexdef from pg_indexes where tablename = 'watch_creations'`);
  assert.ok(definitions.some((definition) => /\(user_id, created_at\)/.test(definition)), definitions.join('\n'));
});

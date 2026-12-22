// Confirm Watch (ticket #8): POST /watches/<id>/confirm makes the observed value the Baseline and the
// Watch Active, with a first due time at a random point within the next 15 minutes.
// The stack is the one of the first Check tests (API, worker, queue, fake shop). Only the first test
// goes through the real flow; the others put a Watch into the state they need with SQL.
//
// R1  confirming makes the observed value the Baseline and the Watch Active, and nothing else changes
// R2  the first due time is a random point within 15 minutes, taken from database time
// R3  a Pending Watch with no value is refused with 409 and its own message, and is not changed
// R4  an Active Watch answers 200 as it is, and is not changed
// R5  a Broken Watch is refused with 409 and its own message, and is not changed
// R6  another User's Watch, an unknown ID and an ID that is not a UUID get the same 404, and nothing changes
// R7  no token or an invalid one gets 401, and nothing changes
// R8  two confirms sent together both get 200, and the row is updated once
// R9  the new columns exist and are empty while Pending; Get Watch does not show them
// R10 a Pending Watch older than 24 hours can still be confirmed
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import {
  SECRET, assertStatus, byId, decodeJwt, request, signJwt,
} from './auth-helpers.mjs';
import { cleanup, sql } from './helpers.mjs';
import {
  closeQueueClient, createWatchOn, getWatch, html, newSession, setPage, startFirstCheckStack, waitForValue,
  watchRow, watchView,
} from './first-check-helpers.mjs';
import { jobIdOf, setDue } from './scheduler-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());
after(async () => {
  closeQueueClient();
  await cleanup();
});

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const BROKEN_MESSAGE = 'A Broken Watch cannot be confirmed';
const NO_VALUE = 'The Watch has no value to confirm yet';

const bearer = (token) => (token === undefined ? {} : { authorization: `Bearer ${token}` });
const confirmWatch = (session, id) =>
  request('POST', `/watches/${id}/confirm`, { headers: bearer(session?.accessToken) });

// A page on which the selector matches nothing, so the first Check of a Watch on it never gives a value
// and the worker cannot disturb the state that a test sets with SQL.
let emptyPage;
async function newWatch(session, assignments) {
  await started();
  emptyPage ??= await setPage(html('<p>nothing to see</p>'));
  const id = await createWatchOn(session, emptyPage.address, '#t');
  // Wait for the first Check to store its reason, so the
  // worker cannot change the row while a test compares it.
  for (const start = Date.now(); (await watchRow(id)).failure_reason === null;) {
    if (Date.now() - start > 180_000) throw new Error(`Watch ${id} got no failure reason within 180 seconds`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (assignments) await sql(`update watches set ${assignments} where ${byId(id)}`);
  return id;
}
const pending = (session, value = '19.99 EUR') =>
  newWatch(session, `observed_value = '${value.replaceAll("'", "''")}'`);
const noValue = (session) => newWatch(session);
async function active(session) {
  const id = await newWatch(session, `status = 'active', observed_value = 'new value', baseline = 'old value',
    confirmed_at = now() - interval '3 hours'`);
  await setDue(id, `now() + interval '7 minutes'`);
  return id;
}
const broken = (session) => newWatch(session, `status = 'broken', observed_value = '19.99 EUR'`);

// Seconds since 1970, from the database clock that the service uses.
const dbNow = async () => Number((await sql('select extract(epoch from clock_timestamp())'))[0]) * 1000;
// A VM clock can step backwards by tens of milliseconds between two readings, so the request window allows this much either way.
const CLOCK_SLACK_MS = 1000;
async function timesOf(id) {
  const [line] = await sql(
    // The first execution of the Watch's page-check job: the scheduler may already have sent it, up to
    // 5 minutes early, and planned the next.
    `select extract(epoch from confirmed_at), extract(epoch from (
       select min(scheduled_at) from job_executions where job_id = ${jobIdOf(id)})) from watches where ${byId(id)}`,
  );
  const [confirmed, due] = line.split('|').map((value) => Number(value) * 1000);
  return { confirmed, due };
}

// The row as text, so that two readings can be compared field by field.
async function rowOf(id) {
  const row = await watchRow(id);
  assert.ok(row, `the Watch ${id} is gone`);
  return row;
}
const without = (row, names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));

// Later tickets add fields to this answer, so the fields are checked one by one.
const PRIVATE = ['pageAddress', 'selector', 'alternativeSelectors', 'userId', 'user_id'];
function assertAnswer(body, { id, status, observedValue }) {
  assert.equal(body.id, id);
  assert.equal(body.status, status);
  assert.ok('observedValue' in body, 'observedValue is missing');
  assert.equal(body.observedValue, observedValue);
  for (const name of PRIVATE) assert.ok(!(name in body), `the answer shows ${name}`);
}

// Asserts a refusal and that the row is the same afterwards.
async function assertRefused(session, id, status, message) {
  const before = await rowOf(id);
  const response = await confirmWatch(session, id);
  assertStatus(response, status, 'confirm');
  if (message !== undefined) assert.equal(response.body?.message, message);
  assert.deepEqual(await rowOf(id), before, 'the refused request changed the row');
  return response;
}

test('[R1][R9] real flow: after the first Check, confirm returns 200 with "active" and the value, and the row holds the Baseline', async () => {
  await started();
  const session = await newSession();
  const shop = await setPage(html('<p>Price: <span id="t">19.99 EUR</span></p>'));
  const id = await createWatchOn(session, shop.address);
  const seen = await waitForValue(session, id);
  assert.equal(seen.status, 'pending');
  const before = await rowOf(id);
  const start = await dbNow();

  const response = await confirmWatch(session, id);
  const end = await dbNow();
  assertStatus(response, 200, 'confirm');
  assertAnswer(response.body, { id, status: 'active', observedValue: '19.99 EUR' });

  // Get Watch now shows the Watch as Active, and still shows nothing of the Baseline or the due time.
  const again = await getWatch(session, id);
  assertStatus(again, 200, 'get watch');
  assertAnswer(again.body, { id, status: 'active', observedValue: '19.99 EUR' });
  for (const name of ['baseline', 'nextDueAt', 'next_due_at', 'confirmedAt', 'confirmed_at']) {
    assert.ok(!(name in again.body), `Get Watch shows ${name}`);
  }

  const row = await rowOf(id);
  assert.equal(row.status, 'active');
  assert.equal(row.baseline, '19.99 EUR');
  assert.equal(row.observed_value, '19.99 EUR');
  const { confirmed, due } = await timesOf(id);
  assert.ok(confirmed >= start - CLOCK_SLACK_MS && confirmed <= end + CLOCK_SLACK_MS, 'confirmed_at is not the time of the request');
  assert.ok(due >= start - CLOCK_SLACK_MS && due <= end + FIFTEEN_MINUTES_MS + CLOCK_SLACK_MS, 'next_due_at is outside the next 15 minutes');
  // Confirming changes the status, the Baseline and the two times, and nothing else.
  const changed = ['status', 'baseline', 'confirmed_at', 'next_due_at'];
  assert.deepEqual(without(row, changed), without(before, changed));
});

test('[R9] a new Watch has an empty Baseline, due time and confirmation time', async () => {
  const session = await newSession();
  const id = await noValue(session);
  const row = await rowOf(id);
  for (const name of ['baseline', 'next_due_at', 'confirmed_at']) {
    assert.ok(name in row, `the column ${name} is missing`);
    assert.equal(row[name], null, `${name} is not empty`);
  }
  assert.equal(row.status, 'pending');
});

test('[R2] 20 confirms each get a first due time within 15 minutes of their request, and the times are spread out', async () => {
  await started();
  const offsets = [];
  const sessions = await Promise.all(Array.from({ length: 20 }, () => newSession()));
  const ids = await Promise.all(sessions.map((session) => pending(session)));
  for (const [index, session] of sessions.entries()) {
    const start = await dbNow();
    const response = await confirmWatch(session, ids[index]);
    const end = await dbNow();
    assertStatus(response, 200, `confirm ${index}`);
    const { confirmed, due } = await timesOf(ids[index]);
    assert.ok(confirmed >= start - CLOCK_SLACK_MS && confirmed <= end + CLOCK_SLACK_MS, `${index}: confirmed_at is not the time of the request`);
    assert.ok(due >= start - CLOCK_SLACK_MS, `${index}: next_due_at is before the request`);
    assert.ok(due <= end + FIFTEEN_MINUTES_MS + CLOCK_SLACK_MS, `${index}: next_due_at is more than 15 minutes after the request`);
    offsets.push(due - confirmed);
  }
  for (const offset of offsets) assert.ok(offset >= -1 && offset <= FIFTEEN_MINUTES_MS + 1, `offset ${offset}`);
  // Uniform draws over 15 minutes land within 2 minutes of each other with a chance far below one in a billion.
  assert.ok(new Set(offsets).size > 1, 'every Watch got the same due time');
  assert.ok(Math.max(...offsets) - Math.min(...offsets) > 2 * 60 * 1000, 'the due times are not spread out');
});

test('[R3] a Pending Watch with no value gets 409 "The Watch has no value to confirm yet", and the row is unchanged', async () => {
  const session = await newSession();
  const id = await noValue(session);
  const response = await assertRefused(session, id, 409, NO_VALUE);
  assert.notEqual(response.body.message, BROKEN_MESSAGE);
  const row = await rowOf(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.baseline, null);
  assert.equal(row.confirmed_at, null);
  assert.equal(row.next_due_at, null);
  // The same Watch can be confirmed as soon as it has a value.
  await sql(`update watches set observed_value = '5 EUR' where ${byId(id)}`);
  const later = await confirmWatch(session, id);
  assertStatus(later, 200, 'confirm with a value');
  assertAnswer(later.body, { id, status: 'active', observedValue: '5 EUR' });
});

test('[R4] confirming an Active Watch again gets 200 with the same answer, and the row is unchanged', async () => {
  const session = await newSession();
  const id = await pending(session, '42 USD');
  const first = await confirmWatch(session, id);
  assertStatus(first, 200, 'first confirm');
  const before = await rowOf(id);
  assert.equal(before.status, 'active');
  const second = await confirmWatch(session, id);
  assertStatus(second, 200, 'second confirm');
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(await rowOf(id), before, 'the second confirm changed the row');
});

test('[R4] an Active Watch whose Baseline differs from its value is answered as it is, without changing the Baseline or the times', async () => {
  const session = await newSession();
  const id = await active(session);
  const before = await rowOf(id);
  assert.equal(before.baseline, 'old value');
  const response = await confirmWatch(session, id);
  assertStatus(response, 200, 'confirm');
  assertAnswer(response.body, { id, status: 'active', observedValue: 'new value' });
  assert.deepEqual(await rowOf(id), before, 'the confirm changed the row');
});

test('[R5] a Broken Watch gets 409 "A Broken Watch cannot be confirmed", and the row is unchanged', async () => {
  const session = await newSession();
  const id = await broken(session);
  const response = await assertRefused(session, id, 409, BROKEN_MESSAGE);
  assert.notEqual(response.body.message, NO_VALUE);
  assert.equal((await rowOf(id)).status, 'broken');
  assert.equal((await rowOf(id)).baseline, null);
});

test('[R6] another User\'s Watch, an unknown ID and an ID that is not a UUID all get the same 404, and the Watch is unchanged', async () => {
  const owner = await newSession();
  const other = await newSession();
  const id = await pending(owner);
  const before = await rowOf(id);
  const answers = {
    'another User': await confirmWatch(other, id),
    'an unknown UUID': await confirmWatch(other, randomUUID()),
    'an unknown UUID of the owner': await confirmWatch(owner, randomUUID()),
    'text': await confirmWatch(owner, 'not-a-uuid'),
    'a number': await confirmWatch(owner, '123'),
    'a quote': await confirmWatch(owner, encodeURIComponent("' or '1'='1")),
    'a UUID with extra text': await confirmWatch(owner, `${id}x`),
    'a very long ID': await confirmWatch(owner, 'a'.repeat(5000)),
  };
  // The same answer that Get Watch gives.
  const getAnswer = await getWatch(other, id);
  assertStatus(getAnswer, 404, 'get watch of another User');
  for (const [name, response] of Object.entries(answers)) {
    assertStatus(response, 404, name);
    assert.ok(!response.text.includes(owner.userId), `${name}: the answer names the owner`);
    assert.equal(response.text, getAnswer.text, `${name}: not the answer of Get Watch`);
  }
  assert.deepEqual(await rowOf(id), before, 'a refused request changed the row');
  // The owner can confirm it, so the refusals above were caused by who asked.
  const mine = await confirmWatch(owner, id);
  assertStatus(mine, 200, 'the owner');
  assertAnswer(mine.body, { id, status: 'active', observedValue: '19.99 EUR' });
});

test('[R6] another User cannot confirm an Active, a Broken or a valueless Watch either, and gets the 404 and no 409', async () => {
  const owner = await newSession();
  const other = await newSession();
  const ids = [await active(owner), await broken(owner), await noValue(owner)];
  for (const id of ids) {
    await assertRefused(other, id, 404);
    assertStatus(await confirmWatch(owner, id), id === ids[0] ? 200 : 409, 'the owner');
  }
});

test('[R7] no token or an invalid one gets 401, and the Watch is unchanged', async () => {
  const session = await newSession();
  const id = await pending(session);
  const before = await rowOf(id);
  const { payload } = decodeJwt(session.accessToken);
  const tokens = {
    'no token': undefined,
    'text': 'not-a-token',
    'an empty token': '',
    'a token signed with another secret': signJwt(payload, { secret: `${SECRET}-other` }),
    'an expired token': signJwt({ ...payload, iat: payload.iat - 3600, exp: payload.iat - 1800 }),
    'a refresh token': session.refreshToken,
  };
  for (const [name, token] of Object.entries(tokens)) {
    const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
    assertStatus(await request('POST', `/watches/${id}/confirm`, { headers }), 401, name);
  }
  assertStatus(await request('POST', `/watches/${id}/confirm`,
    { headers: { authorization: `Basic ${session.accessToken}` } }), 401, 'a token that is not a bearer token');
  // The token is checked before the ID, so an unknown ID gets 401 too.
  assertStatus(await request('POST', `/watches/${randomUUID()}/confirm`), 401, 'an unknown ID and no token');
  assert.deepEqual(await rowOf(id), before, 'a refused request changed the row');
  // Passes, so that each refusal above is caused by the token.
  assertStatus(await confirmWatch(session, id), 200, 'a valid token');
});

test('[R8] two confirms sent together both get 200 with the same answer, and the row is updated once', async () => {
  const session = await newSession();
  const ids = await Promise.all([1, 2, 3].map(() => pending(session)));
  // Counts the updates of each row, so that a second update with the same values would show.
  await sql(`create table confirm_update_log (watch_id uuid not null);
    create function log_confirm_update() returns trigger language plpgsql as
      $$ begin insert into confirm_update_log values (new.id); return new; end $$;
    create trigger log_confirm_update after update on watches for each row execute function log_confirm_update()`);
  try {
    const answers = await Promise.all(ids.flatMap((id) => [confirmWatch(session, id), confirmWatch(session, id)]));
    for (const [index, response] of answers.entries()) assertStatus(response, 200, `confirm ${index}`);
    for (const [index, id] of ids.entries()) {
      const [first, second] = answers.slice(index * 2, index * 2 + 2);
      assertAnswer(first.body, { id, status: 'active', observedValue: '19.99 EUR' });
      assert.deepEqual(second.body, first.body);
      const updates = Number((await sql(`select count(*) from confirm_update_log where watch_id = '${id}'`))[0]);
      assert.equal(updates, 1, `Watch ${index} was updated ${updates} times`);
      const row = await rowOf(id);
      assert.equal(row.status, 'active');
      assert.equal(row.baseline, '19.99 EUR');
      assert.ok(row.confirmed_at && row.next_due_at, 'the times are not set');
    }
  } finally {
    await sql(`drop trigger log_confirm_update on watches; drop function log_confirm_update();
      drop table confirm_update_log`);
  }
});

test('[R10] a Pending Watch older than 24 hours can still be confirmed', async () => {
  const session = await newSession();
  const id = await newWatch(session, `observed_value = '7 EUR', created_at = now() - interval '3 days'`);
  const response = await confirmWatch(session, id);
  assertStatus(response, 200, 'confirm');
  assertAnswer(response.body, { id, status: 'active', observedValue: '7 EUR' });
  const row = await rowOf(id);
  assert.equal(row.status, 'active');
  assert.equal(row.baseline, '7 EUR');
});

test('[R1] a value with quotes, commas, a newline and non-Latin text becomes the Baseline exactly as it is', async () => {
  const session = await newSession();
  const value = `it's "19,99" €\n価格 ñ`;
  const id = await pending(session, value);
  const response = await confirmWatch(session, id);
  assertStatus(response, 200, 'confirm');
  assertAnswer(response.body, { id, status: 'active', observedValue: value });
  assert.equal((await rowOf(id)).baseline, value);
});

test('[R1] confirming one Watch leaves the Watches of the same User, and of others, as they were', async () => {
  const session = await newSession();
  const other = await newSession();
  const target = await pending(session);
  const sibling = await pending(session);
  const stranger = await pending(other);
  const before = [await rowOf(sibling), await rowOf(stranger)];
  assertStatus(await confirmWatch(session, target), 200, 'confirm');
  assert.equal((await rowOf(target)).status, 'active');
  assert.deepEqual([await rowOf(sibling), await rowOf(stranger)], before);
});

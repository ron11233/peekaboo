// List and delete your own Watches (ticket #10): GET /watches and DELETE /watches/<id>.
// Same stack as the first Check tests (API, worker, queue, fake shop). States are set with SQL.
//
// R1  the list holds only the User's own Watches, each with id, pageAddress, status, observedValue,
//     failureReason and lastChange (null), and without the selector or its alternatives
// R2  Pending, Active and Broken Watches all appear, newest first by creation time
// R3  a User with no Watches gets 200 and an empty array
// R4  deleting one's own Pending, Active or Broken Watch gets 204 with no body and removes the row;
//     Get Watch then gets 404, the list no longer shows it, and the other Watches stay
// R5  another User's Watch gets 404 and its row is unchanged; an unknown ID, an ID that is not a UUID
//     and a repeated Delete get the same 404
// R6  deleting a Pending Watch while its first Check is queued or running leaves it deleted
// R7  no token or an invalid one gets 401 on both routes, and nothing is deleted
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import {
  SECRET, assertStatus, byId, byUser, decodeJwt, request, signJwt,
} from './auth-helpers.mjs';
import { cleanup, sleep, sql } from './helpers.mjs';
import {
  closeQueueClient, createWatchOn, getWatch, html, newSession as signInNew, setPage, startFirstCheckStack,
  waitForQueueEmpty, watchRow, withWorkerStopped,
} from './first-check-helpers.mjs';
import { setDue } from './scheduler-helpers.mjs';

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
const bearer = (token) => (token === undefined ? {} : { authorization: `Bearer ${token}` });
const listWatches = (session) => request('GET', '/watches', { headers: bearer(session?.accessToken) });
const deleteWatch = (session, id) => request('DELETE', `/watches/${id}`, { headers: bearer(session?.accessToken) });
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

// A page on which the selector matches nothing, so the first Check never gives a value. The Watch
// waits for the reason of that Check, so the worker cannot change the row while a test uses it.
let emptyPage;
async function newWatch(session, assignments) {
  await started();
  emptyPage ??= await setPage(html('<p>nothing to see</p>'));
  const id = await createWatchOn(session, emptyPage.address, '#t');
  for (const start = Date.now(); (await watchRow(id)).failure_reason === null;) {
    if (Date.now() - start > 60_000) throw new Error(`Watch ${id} got no failure reason within 60 seconds`);
    await sleep(200);
  }
  if (assignments) await sql(`update watches set ${assignments} where ${byId(id)}`);
  return id;
}
const ago = (minutes) => `created_at = now() - interval '${minutes} minutes'`;
const pending = (session, minutes) =>
  newWatch(session, `failure_reason = null, observed_value = '19.99 EUR', ${ago(minutes)}`);
// Its page-check job is due in a day, so that the scheduler leaves it alone.
async function active(session, minutes) {
  const id = await newWatch(session, `status = 'active', failure_reason = null, observed_value = 'new value',
    baseline = 'old value', confirmed_at = now() - interval '3 hours', ${ago(minutes)}`);
  await setDue(id, `now() + interval '1 day'`);
  return id;
}
const broken = (session, minutes) =>
  newWatch(session, `status = 'broken', failure_reason = 'page_gone', observed_value = null, ${ago(minutes)}`);

const rowOf = async (id) => {
  const row = await watchRow(id);
  assert.ok(row, `the Watch ${id} is gone`);
  return row;
};
const idsOf = (response) => response.body.map((entry) => entry.id);
const countOf = async (id) => Number((await sql(`select count(*) from watches where ${byId(id)}`))[0]);

async function assertList(session) {
  const response = await listWatches(session);
  assertStatus(response, 200, 'list');
  assert.ok(Array.isArray(response.body), `the list is not an array: ${response.text}`);
  return response;
}

test('[R1] the list shows only the User\'s own Watches, with the agreed fields and nothing private', async () => {
  const session = await newSession();
  const other = await newSession();
  const mine = await pending(session, 5);
  const theirs = await pending(other, 4);
  const response = await assertList(session);
  assert.deepEqual(idsOf(response), [mine]);
  assert.ok(!response.text.includes(theirs), 'the list shows another User\'s Watch');
  const [entry] = response.body;
  assert.deepEqual(Object.keys(entry).sort(),
    ['failureReason', 'id', 'lastChange', 'observedValue', 'pageAddress', 'status']);
  assert.equal(entry.id, mine);
  assert.equal(entry.pageAddress, (await rowOf(mine)).page_address);
  assert.equal(entry.status, 'pending');
  assert.equal(entry.observedValue, '19.99 EUR');
  assert.equal(entry.failureReason, null);
  assert.equal(entry.lastChange, null);
  for (const name of ['selector', 'alternativeSelectors', 'userId', 'user_id', 'baseline']) {
    assert.ok(!(name in entry), `the list shows ${name}`);
  }
  // The other User sees their own Watch only.
  assert.deepEqual(idsOf(await assertList(other)), [theirs]);
});

test('[R1][R2] a Broken Watch shows its failure reason, and Pending, Active and Broken Watches come newest first', async () => {
  const session = await newSession();
  const oldest = await active(session, 30);
  const middle = await broken(session, 20);
  const newest = await pending(session, 10);
  const response = await assertList(session);
  assert.deepEqual(idsOf(response), [newest, middle, oldest]);
  assert.deepEqual(response.body.map((entry) => entry.status), ['pending', 'broken', 'active']);
  assert.deepEqual(response.body.map((entry) => entry.failureReason), [null, 'page_gone', null]);
  assert.deepEqual(response.body.map((entry) => entry.observedValue), ['19.99 EUR', null, 'new value']);
  assert.ok(response.body.every((entry) => entry.lastChange === null));
  // A new Watch comes first.
  const latest = await newWatch(session);
  assert.deepEqual(idsOf(await assertList(session)), [latest, newest, middle, oldest]);
});

test('[R3] a User with no Watches gets 200 and an empty array', async () => {
  await started();
  const session = await newSession();
  const response = await listWatches(session);
  assertStatus(response, 200, 'list');
  assert.deepEqual(response.body, []);
  // Positive: the same User gets a Watch and then sees it.
  const id = await newWatch(session);
  assert.deepEqual(idsOf(await assertList(session)), [id]);
});

for (const [name, make] of [['Pending', pending], ['Active', active], ['Broken', broken]]) {
  test(`[R4] deleting one's own ${name} Watch gets 204 with no body, and the row, the Get Watch and the list entry are gone`, async () => {
    const session = await newSession();
    const keep = await pending(session, 20);
    const id = await make(session, 10);
    const response = await deleteWatch(session, id);
    assertStatus(response, 204, 'delete');
    assert.equal(response.text, '');
    assert.equal(await countOf(id), 0, 'the row is still there');
    assertStatus(await getWatch(session, id), 404, 'get watch after delete');
    assert.deepEqual(idsOf(await assertList(session)), [keep]);
    // The other Watch of the User is untouched, and can be read and deleted in turn.
    assertStatus(await getWatch(session, keep), 200, 'get the other Watch');
    assertStatus(await deleteWatch(session, keep), 204, 'delete the other Watch');
    assert.deepEqual((await assertList(session)).body, []);
  });
}

test('[R4] deleting a Watch does not remove the Watches or the User of anyone else', async () => {
  const session = await newSession();
  const other = await newSession();
  const mine = await pending(session, 5);
  const theirs = await pending(other, 5);
  const before = await rowOf(theirs);
  assertStatus(await deleteWatch(session, mine), 204, 'delete');
  assert.deepEqual(await rowOf(theirs), before);
  assert.deepEqual(idsOf(await assertList(other)), [theirs]);
  assert.equal(Number((await sql(`select count(*) from users where id = ${literal(session.userId)}`))[0]), 1);
});

test('[R5] another User\'s Watch gets 404 and the row is unchanged, and the owner can still use it', async () => {
  const owner = await newSession();
  const intruder = await newSession();
  const id = await active(owner, 5);
  const before = await rowOf(id);
  const response = await deleteWatch(intruder, id);
  assertStatus(response, 404, 'delete of another User\'s Watch');
  assert.deepEqual(await rowOf(id), before, 'the request changed the row');
  assert.deepEqual(idsOf(await assertList(owner)), [id]);
  assert.deepEqual((await assertList(intruder)).body, []);
  // Positive: the owner deletes it.
  assertStatus(await deleteWatch(owner, id), 204, 'delete by the owner');
  assert.equal(await countOf(id), 0);
});

test('[R5] an unknown ID, an ID that is not a UUID, another User\'s Watch and a repeated Delete all get the same 404', async () => {
  const session = await newSession();
  const other = await newSession();
  const mine = await pending(session, 5);
  const theirs = await pending(other, 5);
  assertStatus(await deleteWatch(session, mine), 204, 'first delete');
  const answers = {
    'a repeated delete': await deleteWatch(session, mine),
    'an unknown ID': await deleteWatch(session, randomUUID()),
    'an ID that is not a UUID': await deleteWatch(session, 'not-a-uuid'),
    'a number': await deleteWatch(session, '12345'),
    'an ID with a quote': await deleteWatch(session, encodeURIComponent("' or true --")),
    'another User\'s Watch': await deleteWatch(session, theirs),
  };
  for (const [name, response] of Object.entries(answers)) assertStatus(response, 404, name);
  const first = answers['a repeated delete'];
  for (const [name, response] of Object.entries(answers)) {
    assert.equal(response.text, first.text, `${name}: the answer differs from the repeated delete`);
  }
  assert.equal(await countOf(theirs), 1, 'another User\'s Watch was deleted');
});

test('[R6] deleting a Pending Watch whose first Check is queued leaves it deleted after the worker has run', async () => {
  await started();
  const session = await newSession();
  const shop = await setPage(html('<span id="t">19.99 EUR</span>'));
  let id;
  await withWorkerStopped(async () => {
    id = await createWatchOn(session, shop.address);
    assertStatus(await deleteWatch(session, id), 204, 'delete while queued');
    assert.equal(await countOf(id), 0);
  });
  await waitForQueueEmpty();
  assert.equal(await countOf(id), 0, 'the worker brought the Watch back');
  assertStatus(await getWatch(session, id), 404, 'get watch after the worker ran');
  assert.deepEqual((await assertList(session)).body, []);
  // Positive: the worker is working, so a new Watch gets its first Check.
  const next = await createWatchOn(session, shop.address);
  for (const start = Date.now(); (await rowOf(next)).observed_value === null;) {
    if (Date.now() - start > 60_000) throw new Error('the worker did not read the next Watch');
    await sleep(500);
  }
});

test('[R6] deleting a Pending Watch right after it is created, while its first Check may be running, leaves it deleted', async () => {
  await started();
  const session = await newSession();
  const shop = await setPage(html('<span id="t">19.99 EUR</span>'));
  const ids = [];
  for (let index = 0; index < 5; index += 1) {
    const id = await createWatchOn(session, shop.address);
    ids.push(id);
    assertStatus(await deleteWatch(session, id), 204, `delete ${index}`);
  }
  await waitForQueueEmpty();
  for (const id of ids) {
    assert.equal(await countOf(id), 0, `the Watch ${id} is back`);
    assertStatus(await getWatch(session, id), 404, `get watch ${id}`);
  }
  assert.deepEqual((await assertList(session)).body, []);
  assert.equal(Number((await sql(`select count(*) from watches where ${byUser(session.userId)}`))[0]), 0);
});

test('[R7] no token or an invalid one gets 401 on both routes, and nothing is deleted', async () => {
  const session = await newSession();
  const id = await pending(session, 5);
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
    const headers = bearer(token);
    assertStatus(await request('GET', '/watches', { headers }), 401, `list with ${name}`);
    assertStatus(await request('DELETE', `/watches/${id}`, { headers }), 401, `delete with ${name}`);
  }
  const basic = { authorization: `Basic ${session.accessToken}` };
  assertStatus(await request('GET', '/watches', { headers: basic }), 401, 'list with a token that is not a bearer token');
  assertStatus(await request('DELETE', `/watches/${id}`, { headers: basic }), 401, 'delete with a token that is not a bearer token');
  // The token is checked before the ID, so an unknown ID gets 401 too.
  assertStatus(await request('DELETE', `/watches/${randomUUID()}`), 401, 'an unknown ID and no token');
  assert.deepEqual(await rowOf(id), before, 'a refused request changed the row');
  // Passes, so that each refusal above is caused by the token.
  assert.deepEqual(idsOf(await assertList(session)), [id]);
  assertStatus(await deleteWatch(session, id), 204, 'delete with a valid token');
});

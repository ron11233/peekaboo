// A value that differs on two looks becomes a Change (ticket #13). The stack is the one of the
// scheduler tests. The scheduler stays stopped: tests send plain-check jobs themselves. They stop the
// stack's check worker and start their own with the second-look delay they need.
//
// R1  a value that differs from the Baseline is read a second time after the configured delay, and
//     the queue is empty afterwards
// R2  with no setting the delay is 10 seconds
// R3  different on both looks: a Change (old = Baseline, new = look 2), the Baseline and the observed
//     value become the new value, and one "changed" Check with it
// R4  back to the Baseline on the second look: one "unchanged" Check, no Change, same Baseline
// R5  a third value on the second look is the Change; the value of look 1 is not used
// R6  the list shows the new value and the newest Change as {oldValue, newValue, at}, or null, and
//     only the User's own
// R7  SECOND_LOOK_DELAY_SECONDS takes whole seconds from 0 to 900; the check worker refuses to start
//     on anything else
// R8  the second look is a delayed job {executionId, attempt, step: 2} on the same queue, the next step
//     of the same execution: nothing is recorded before it, and the worker is free meanwhile
// R9  a job whose step is not a whole number of at least 1 is dropped with a warning
// R10 an unreadable second look records one "failed" Check and the job is deleted
// R11 a Change is recorded only with a newly inserted Check: a second delivery changes nothing
// R12 a second-look job for a Watch that is gone or not Active records nothing and is deleted
// R13 the result waits for a lock on the Watch and uses the Baseline and status read under it
// R14 the Check, the Change and the Baseline are saved together or not at all
// R15 the changes table: its columns, an index for the newest Change, erased with the Watch
// R16 a first look that equals the Baseline or cannot read the page has no second look
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { assertStatus, request, signIn } from './auth-helpers.mjs';
import {
  cleanup, composeArgs, composeOk, inspect, logs, run, sleep, sql, trySql, waitFor, withSettings,
} from './helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, closeQueueClient, getWatch, html, setPage, shopRequests, startFirstCheckStack,
  watchRow, withShop,
} from './first-check-helpers.mjs';
import {
  ago, checksOf, closeSchedulerQueueClient, executionDue, executionFor, idOf, insertWatch, nextStepOf,
  plainQueueCounts, plainQueueUrl, resetState, sameInstant, sendPlainJob, takeJobs, waitForPlainQueueEmpty,
} from './scheduler-helpers.mjs';

// A setting from the developer's shell must not change what the tests see.
delete process.env.SECOND_LOOK_DELAY_SECONDS;

const SETTING = 'SECOND_LOOK_DELAY_SECONDS';
const SHORT = 3;

// Only to empty the queue between tests: a delayed job cannot be taken off it.
const sqs = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  useQueueUrlAsEndpoint: false,
});
const purge = async () =>
  sqs.send(new PurgeQueueCommand({ QueueUrl: await plainQueueUrl() }), { abortSignal: AbortSignal.timeout(20_000) });

let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await startFirstCheckStack();
    await composeOk(['stop', 'scheduler', 'check-worker'], { files: withShop() });
    await sleep(PLAIN_POLL_LEFTOVER);
  })());

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  sqs.destroy();
  await cleanup();
});

// The check worker ------------------------------------------------------------------------------

// The delay of the running worker: a number, 'default', or undefined when none runs.
let running;

async function stopWorker() {
  if (running === undefined) return;
  running = undefined;
  await composeOk(['stop', 'check-worker'], { files: withShop() });
  // A long poll that the stopped worker left open would still take the next job.
  await sleep(PLAIN_POLL_LEFTOVER);
}

// Recreates the check worker with this value of the setting; null leaves the setting out.
async function createWorker(value) {
  const up = (files) => composeOk(['up', '-d', '--no-deps', '--force-recreate', 'check-worker'], { files: withShop(files) });
  if (value === null) await up();
  else await withSettings('check-worker', { [SETTING]: String(value) }, up);
}

// An empty database and queue, and a check worker with this delay that has proved to take jobs.
async function fresh(delay = SHORT) {
  await quiet();
  const wanted = delay ?? 'default';
  if (running !== wanted) await stopWorker();
  await resetState();
  await purge();
  if (running === wanted) return;
  await createWorker(delay);
  running = wanted;
  try {
    const warm = await watchOnPage('<span id="t">warm</span>', 'warm');
    await sendPlainJob(await jobFor(warm.id));
    await checksAfter(warm.id, 1, 90_000);
    await sql(`delete from watches where ${idOf(warm.id)}`);
    await waitForPlainQueueEmpty();
  } catch (error) {
    running = undefined;
    throw error;
  }
}

// Watches, jobs and results ---------------------------------------------------------------------

const shop = (value) => html(`<span id="t">${value}</span>`);

// An Active Watch on a new fake page, with the Baseline given.
async function watchOnPage(markup, baseline, options = {}) {
  const page = await setPage(html(markup));
  const id = await insertWatch({ address: page.address, baseline, ...options });
  return { id, page };
}
const watchShowing = (value, baseline, options) => watchOnPage(`<span id="t">${value}</span>`, baseline, options);
const flip = (page, value) => setPage(shop(value), { path: page.path });

// The message of the Watch's planned execution, at its due time, or of a new one due now.
const jobFor = (id) => executionFor(id);
const secondJobFor = async (id) => nextStepOf(await jobFor(id));

const checksAfter = (id, count, timeout = 30_000) =>
  waitFor(`${count} Check(s) of ${id}`, async () => {
    const rows = await checksOf(id);
    return rows.length >= count && rows;
  }, timeout);

async function changesOf(id) {
  const rows = await sql(`select row_to_json(c) from changes c where watch_id = '${id}' order by created_at`);
  return rows.map((row) => JSON.parse(row));
}
const pairs = (changes) => changes.map((change) => [change.old_value, change.new_value]);
const results = (checks) => checks.map((check) => [check.result, check.value]);
const valuesOfWatch = async (id) => {
  const row = await watchRow(id);
  return { baseline: row.baseline, observed: row.observed_value };
};

// Polls often, so that the time of a request is known closely. Returns when it was first seen.
// Setting a page again starts its count of requests from zero.
async function requestSeen(page, count = 1, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((await shopRequests(page.path)).length >= count) return Date.now();
    await sleep(150);
  }
  assert.fail(`the page was not read ${count} time(s)`);
}
const requestCount = async (page) => (await shopRequests(page.path)).length;

// The first job is done and deleted, and only the delayed second look is left.
const onlyDelayed = (count = 1) =>
  waitFor(`${count} delayed job(s) and nothing else`, async () => {
    const { waiting, inFlight, delayed } = await plainQueueCounts();
    return waiting === 0 && inFlight === 0 && delayed === count;
  }, 20_000);

// Proof that the worker records a Change, for tests that expect nothing from other jobs.
async function aChange() {
  const good = await watchShowing('new', 'old');
  await sendPlainJob(await secondJobFor(good.id));
  await checksAfter(good.id, 1);
  assert.deepEqual(pairs(await changesOf(good.id)), [['old', 'new']]);
}

// The two looks -----------------------------------------------------------------------------------

test('[R1][R3][R16] a value that differs on both looks is read twice, about 3 s apart, and becomes a Change; an equal value is read once', async () => {
  await fresh();
  const same = await watchShowing('kept', 'kept');
  const differs = await watchShowing('21.50 EUR', '19.99 EUR', { observed: 'something else' });
  const job = await jobFor(differs.id);
  const watchBefore = await watchRow(differs.id);
  await sendPlainJob(await jobFor(same.id));
  await sendPlainJob(job);
  const first = await requestSeen(differs.page, 1);
  const second = await requestSeen(differs.page, 2);
  const gap = second - first;
  assert.ok(gap >= 2000 && gap <= 11_000, `the second look came ${gap} ms after the first, not about 3 s`);

  const checks = await checksAfter(differs.id, 1);
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(differs.id)), [['changed', '21.50 EUR']]);
  const due = await executionDue(job.executionId);
  assert.ok(await sameInstant(checks[0].due_at, due), `due_at ${checks[0].due_at} is not ${due}`);
  assert.deepEqual(pairs(await changesOf(differs.id)), [['19.99 EUR', '21.50 EUR']]);
  const watchAfter = await watchRow(differs.id);
  assert.equal(watchAfter.baseline, '21.50 EUR');
  assert.equal(watchAfter.observed_value, '21.50 EUR');
  assert.equal(watchAfter.status, 'active');
  assert.equal(watchAfter.next_due_at, watchBefore.next_due_at);
  assert.equal(await requestCount(differs.page), 2, 'there were more than two looks');

  assert.deepEqual(results(await checksOf(same.id)), [['unchanged', 'kept']]);
  assert.deepEqual(await changesOf(same.id), []);
  assert.equal(await requestCount(same.page), 1, 'an equal value got a second look');
});

test('[R1][R3] a difference in case only counts as different: a second look, then a Change', async () => {
  await fresh();
  const { id, page } = await watchShowing('Price', 'price');
  await sendPlainJob(await jobFor(id));
  await requestSeen(page, 2);
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(id)), [['changed', 'Price']]);
  assert.deepEqual(pairs(await changesOf(id)), [['price', 'Price']]);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'Price', observed: 'Price' });
});

test('[R4] a value back at the Baseline on the second look records one "unchanged" Check and changes nothing else', async () => {
  await fresh();
  const { id, page } = await watchShowing('glitch', 'steady');
  await sendPlainJob(await jobFor(id));
  await requestSeen(page);
  await flip(page, 'steady');
  await requestSeen(page);
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(id)), [['unchanged', 'steady']]);
  assert.deepEqual(await changesOf(id), []);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'steady', observed: 'steady' });
});

test('[R5] a third value on the second look is the Change and the new Baseline', async () => {
  await fresh();
  const { id, page } = await watchShowing('value A', 'baseline');
  await sendPlainJob(await jobFor(id));
  await requestSeen(page);
  await flip(page, 'value B');
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(id)), [['changed', 'value B']]);
  assert.deepEqual(pairs(await changesOf(id)), [['baseline', 'value B']]);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'value B', observed: 'value B' });
});

test('[R10][R16] an unreadable second look records one "failed" Check and the job is deleted; an unreadable first look has no second look', async () => {
  await fresh();
  const unreadable = await watchOnPage('<p>no such element</p>', 'old');
  const vanishes = await watchShowing('new', 'old');
  const fails = await watchShowing('new', 'old');
  await sendPlainJob(await jobFor(unreadable.id));
  await sendPlainJob(await jobFor(vanishes.id));
  await requestSeen(vanishes.page);
  await setPage(html('<p>no such element</p>'), { path: vanishes.page.path });
  await sendPlainJob(await jobFor(fails.id));
  await requestSeen(fails.page);
  await setPage(shop('new'), { path: fails.page.path, status: 500 });
  await requestSeen(vanishes.page);
  await requestSeen(fails.page);
  await waitForPlainQueueEmpty();
  for (const { id } of [unreadable, vanishes, fails]) {
    assert.deepEqual((await checksOf(id)).map((check) => check.result), ['failed']);
    assert.deepEqual(await changesOf(id), []);
    assert.deepEqual(await valuesOfWatch(id), { baseline: 'old', observed: 'old' });
  }
  assert.equal(await requestCount(unreadable.page), 1, 'an unreadable first look got a second look');
  await aChange();
});

test('[R11] the same second-look job delivered twice leaves one Check and one Change, even if the page changed meanwhile', async () => {
  await fresh();
  const { id, page } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.equal((await checksOf(id)).length, 1);
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']]);

  await flip(page, 'C');
  await sendPlainJob(job);
  await waitForPlainQueueEmpty();
  // Its execution has succeeded: the copy is dropped before the page is read.
  assert.equal(await requestCount(page), 0, 'a handled execution was run again');
  assert.deepEqual(results(await checksOf(id)), [['changed', 'B']]);
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']]);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'B', observed: 'B' });

  // The job of a later due time (a new execution, due now) is a new Check.
  await sendPlainJob(await secondJobFor(id));
  await checksAfter(id, 2);
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B'], ['B', 'C']]);
});

test('[R11] a due time that already has a Check gets no Change and keeps its Baseline', async () => {
  await fresh();
  const { id } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  await sql(`insert into checks (watch_id, due_at, result, value) values ('${id}', '${await executionDue(job.executionId)}', 'unchanged', 'A')`);
  await sendPlainJob(job);
  // A job of another Watch, handled after it, shows that the worker has run.
  await aChange();
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(id)), [['unchanged', 'A']]);
  assert.deepEqual(await changesOf(id), []);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'A', observed: 'A' });
});

test('[R12] a second-look job for a Watch that is gone, Pending or Broken records nothing and is deleted', async () => {
  await fresh();
  const gone = await watchShowing('new', 'old');
  const goneJob = await secondJobFor(gone.id);
  await sql(`delete from watches where ${idOf(gone.id)}`);
  const pending = await watchShowing('new', 'old', { status: 'pending', due: ago('3 minutes') });
  const broken = await watchShowing('new', 'old', { status: 'broken', due: ago('3 minutes') });
  for (const job of [goneJob, await secondJobFor(pending.id), await secondJobFor(broken.id),
    { executionId: randomUUID(), attempt: 1, step: 2 }]) {
    await sendPlainJob(job);
  }
  await aChange();
  await waitForPlainQueueEmpty();
  for (const { id } of [gone, pending, broken]) {
    assert.deepEqual(await checksOf(id), []);
    assert.deepEqual(await changesOf(id), []);
  }
  for (const { id } of [pending, broken]) assert.deepEqual(await valuesOfWatch(id), { baseline: 'old', observed: 'old' });
});

test('[R12] a Watch deleted between the two looks leaves nothing behind and its job is deleted', async () => {
  await fresh();
  const { id, page } = await watchShowing('new', 'old');
  await sendPlainJob(await jobFor(id));
  await requestSeen(page);
  await onlyDelayed(1);
  await sql(`delete from watches where ${idOf(id)}`);
  await waitForPlainQueueEmpty();
  assert.deepEqual(await checksOf(id), []);
  assert.deepEqual(await changesOf(id), []);
  await aChange();
});

// A transaction that locks one Watch, changes it and commits after `seconds`. Resolves once the
// lock is held.
async function holdWatch(id, assignments, seconds) {
  const marker = `pg_sleep(${seconds})`;
  const statement = `begin; select 1 from watches where ${idOf(id)} for update; ` +
    `update watches set ${assignments} where ${idOf(id)}; select ${marker}; commit;`;
  const finished = run('docker', composeArgs([
    'exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"', 'sh', statement,
  ]), { timeout: 120_000 });
  await waitFor('the lock to be held', async () =>
    Number((await sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${marker}%' and pid <> pg_backend_pid()`))[0]) > 0, 30_000);
  return { finished };
}

test('[R13] a second look waits for the lock on the Watch and compares with the Baseline read under it', async () => {
  await fresh();
  const { id, page } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  const { finished } = await holdWatch(id, `baseline = 'B', observed_value = 'B'`, 15);
  await sendPlainJob(job);
  await requestSeen(page, 1, 12_000);
  await sleep(2000);
  assert.deepEqual(await checksOf(id), [], 'a result was saved while the Watch was locked');
  assert.equal((await finished).code, 0, 'the locking transaction failed');
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.deepEqual(results(await checksOf(id)), [['unchanged', 'B']]);
  assert.deepEqual(await changesOf(id), [], 'the Change was judged against an outdated Baseline');
});

test('[R12][R13] a Watch that becomes Broken while its result waits for the lock records nothing', async () => {
  await fresh();
  const { id, page } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  const { finished } = await holdWatch(id, `status = 'broken'`, 14);
  await sendPlainJob(job);
  await requestSeen(page, 1, 12_000);
  assert.equal((await finished).code, 0, 'the locking transaction failed');
  await waitForPlainQueueEmpty();
  assert.deepEqual(await checksOf(id), []);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'A', observed: 'A' });
  await aChange();
  assert.deepEqual(await changesOf(id), []);
});

test('[R14] when saving the new Baseline fails, no Check and no Change are saved and the job stays on the queue', async () => {
  await fresh();
  const { id, page } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused'; end $$;
    create trigger zz_refuse before update on watches for each row execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await requestSeen(page);
    await sleep(4000);
    const { waiting, inFlight } = await plainQueueCounts();
    assert.equal(waiting + inFlight, 1, 'the failed job was deleted');
    assert.deepEqual(await checksOf(id), [], 'the Check was saved without the rest');
    assert.deepEqual(await changesOf(id), [], 'the Change was saved without the rest');
  } finally {
    await trySql('drop trigger if exists zz_refuse on watches; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await checksAfter(id, 1);
  assert.deepEqual(results(await checksOf(id)), [['changed', 'B']]);
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']]);
  assert.deepEqual(await valuesOfWatch(id), { baseline: 'B', observed: 'B' });
  // The failed job would only come back after the visibility timeout.
  await purge();
});

test('[R9] a job whose step is not a whole number of at least 1 is dropped with a warning, while 2 is handled', async () => {
  await fresh();
  const dropped = [];
  for (const step of [0, '2', 1.5, null]) {
    const { id } = await watchShowing('same', 'same');
    dropped.push({ id, job: { ...(await jobFor(id)), step } });
  }
  const warnings = async () => (await logs('check-worker')).split('\n').filter((line) => line.includes('WARN')).length;
  const before = await warnings();
  for (const { job } of dropped) await sendPlainJob(job);
  await waitForPlainQueueEmpty();
  for (const { id, job } of dropped) {
    assert.deepEqual(await checksOf(id), [], `a job with step ${JSON.stringify(job.step)} was handled`);
  }
  assert.ok((await warnings()) - before >= dropped.length, 'not every dropped job gave a warning');
  // With step 2 the job is handled.
  await aChange();
});

// The list and the table ------------------------------------------------------------------------

const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });
async function listOf(session) {
  const response = await request('GET', '/watches', { headers: bearer(session) });
  assertStatus(response, 200, 'list');
  return { text: response.text, byId: Object.fromEntries(response.body.map((entry) => [entry.id, entry])) };
}
const ownedBy = (session, id) => sql(`update watches set user_id = '${session.userId}' where ${idOf(id)}`);

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
function assertLastChange(entry, oldValue, newValue, at) {
  assert.ok(entry.lastChange, 'lastChange is null');
  assert.deepEqual(Object.keys(entry.lastChange).sort(), ['at', 'newValue', 'oldValue']);
  assert.equal(entry.lastChange.oldValue, oldValue);
  assert.equal(entry.lastChange.newValue, newValue);
  assert.match(entry.lastChange.at, ISO);
  // The API may give milliseconds only.
  assert.ok(Math.abs(Date.parse(entry.lastChange.at) - Date.parse(at)) <= 1, `at ${entry.lastChange.at} is not ${at}`);
}

test('[R6] after a Change the list shows the new value and the Change, after a second one the newest; no other Watch shows it', async () => {
  await fresh();
  const owner = await signIn();
  const other = await signIn();
  const { id, page } = await watchShowing('second value', 'first value');
  const quietOne = await watchShowing('same', 'same');
  const theirs = await watchShowing('same', 'same');
  await ownedBy(owner, id);
  await ownedBy(owner, quietOne.id);
  await ownedBy(other, theirs.id);
  assert.equal((await listOf(owner)).byId[id].lastChange, null);

  await sendPlainJob(await jobFor(id));
  await checksAfter(id, 1);
  let list = await listOf(owner);
  let [change] = await changesOf(id);
  assert.equal(list.byId[id].observedValue, 'second value');
  assertLastChange(list.byId[id], 'first value', 'second value', change.created_at);
  assert.equal(list.byId[quietOne.id].lastChange, null);
  const theirList = await listOf(other);
  assert.deepEqual(Object.keys(theirList.byId), [theirs.id]);
  assert.equal(theirList.byId[theirs.id].lastChange, null);
  assert.ok(!theirList.text.includes('first value') && !theirList.text.includes('second value'),
    'another User sees the Change');

  await flip(page, 'third value');
  await sendPlainJob(await jobFor(id));
  await checksAfter(id, 2);
  list = await listOf(owner);
  change = (await changesOf(id)).at(-1);
  assert.equal(list.byId[id].observedValue, 'third value');
  assertLastChange(list.byId[id], 'second value', 'third value', change.created_at);

  // Get Watch is unchanged.
  const one = await getWatch(owner, id);
  assertStatus(one, 200, 'get watch');
  assert.equal(one.body.observedValue, 'third value');
  assert.ok(!('lastChange' in one.body), 'Get Watch shows lastChange');
});

test('[R6] each Watch shows its own newest Change by time, and a User never sees another\'s Changes', async () => {
  await quiet();
  await resetState();
  const owner = await signIn();
  const other = await signIn();
  const ids = {};
  for (const name of ['first', 'second', 'none', 'theirs']) {
    ids[name] = await insertWatch();
    await ownedBy(name === 'theirs' ? other : owner, ids[name]);
  }
  const add = (id, oldValue, newValue, at) =>
    sql(`insert into changes (watch_id, old_value, new_value, created_at) values ('${id}', '${oldValue}', '${newValue}', '${at}')`);
  // The newest is inserted first, so that the order of insertion does not decide.
  await add(ids.first, 'f2', 'f3', '2026-03-03T03:03:03.333Z');
  await add(ids.first, 'f1', 'f2', '2026-01-01T01:01:01.111Z');
  await add(ids.second, 's1', 's2', '2026-02-02T02:02:02.222Z');
  await add(ids.theirs, 'private old', 'private new', '2026-04-04T04:04:04.444Z');
  const list = await listOf(owner);
  assert.deepEqual(Object.keys(list.byId).sort(), [ids.first, ids.second, ids.none].sort());
  assertLastChange(list.byId[ids.first], 'f2', 'f3', '2026-03-03T03:03:03.333Z');
  assertLastChange(list.byId[ids.second], 's1', 's2', '2026-02-02T02:02:02.222Z');
  assert.equal(list.byId[ids.none].lastChange, null);
  assert.ok(!list.text.includes('private'), 'another User\'s Change is shown');
  assertLastChange((await listOf(other)).byId[ids.theirs], 'private old', 'private new', '2026-04-04T04:04:04.444Z');
});

test('[R15] the changes table has the Watch, both values and a time, an index on Watch and time, and is erased with the Watch', async () => {
  await quiet();
  await resetState();
  const columns = Object.fromEntries((await sql(`select column_name, data_type, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'changes'`)).map((row) => {
    const [name, ...rest] = row.split('|');
    return [name, rest.join(' ')];
  }));
  assert.ok(columns.id, 'changes has no id column');
  assert.equal(columns.watch_id, 'uuid NO');
  assert.equal(columns.old_value, 'text NO');
  assert.equal(columns.new_value, 'text NO');
  assert.equal(columns.created_at, 'timestamp with time zone NO');
  const indexes = await sql(`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'changes'`);
  assert.ok(indexes.some((index) => /\(watch_id, created_at( DESC)?\)/.test(index)), `no index on (watch_id, created_at): ${indexes}`);

  const owner = await signIn();
  const gone = await insertWatch();
  const kept = await insertWatch();
  for (const id of [gone, kept]) {
    await ownedBy(owner, id);
    await sql(`insert into changes (watch_id, old_value, new_value) values ('${id}', 'a', 'b')`);
  }
  const [filled] = await changesOf(gone);
  assert.ok(filled.id && filled.created_at, 'id and created_at have no default');
  assertStatus(await request('DELETE', `/watches/${gone}`, { headers: bearer(owner) }), 204, 'delete');
  assert.deepEqual(await changesOf(gone), [], 'the Changes outlived the Watch');
  assert.equal((await changesOf(kept)).length, 1);
});

// The delay ---------------------------------------------------------------------------------------

test('[R8] the second look is a delayed job {executionId, attempt, step: 2}: nothing is recorded before it and the worker is free meanwhile', async () => {
  await fresh(30);
  const differs = await watchShowing('new', 'old');
  const job = await jobFor(differs.id);
  await sendPlainJob(job);
  await requestSeen(differs.page);
  await onlyDelayed(1);
  const same = await watchShowing('same', 'same');
  await sendPlainJob(await jobFor(same.id));
  await checksAfter(same.id, 1, 10_000);
  await onlyDelayed(1);
  assert.deepEqual(await checksOf(differs.id), []);
  assert.deepEqual(await changesOf(differs.id), []);
  assert.deepEqual(await valuesOfWatch(differs.id), { baseline: 'old', observed: 'old' });
  assert.equal(await requestCount(differs.page), 1);

  // With no worker, the delayed job can be read once it becomes visible.
  running = undefined;
  await composeOk(['stop', 'check-worker'], { files: withShop() });
  await waitFor('the delayed job to become visible', async () => (await plainQueueCounts()).waiting === 1, 50_000);
  // The stopped worker's last poll has ended long before the job became visible.
  const bodies = await takeJobs();
  assert.deepEqual(bodies.map((body) => JSON.parse(body)), [{ ...job, step: 2 }]);
});

test('[R2] with no setting the second look comes after 10 seconds', async () => {
  await fresh(null);
  const { id, page } = await watchShowing('new', 'old');
  const sent = Date.now();
  await sendPlainJob(await jobFor(id));
  const first = await requestSeen(page, 1);
  await sleep(Math.max(0, first + 7000 - Date.now()));
  assert.deepEqual(await checksOf(id), []);
  assert.equal(await requestCount(page), 1, 'the second look came before 10 seconds');
  const second = await requestSeen(page, 2);
  // The queue counts whole seconds, and the first request is seen a little late.
  assert.ok(second - first >= 8500, `the second look came after ${second - first} ms`);
  await checksAfter(id, 1);
  assert.ok(Date.now() - sent <= 25_000, `the result took ${Date.now() - sent} ms`);
  assert.deepEqual(pairs(await changesOf(id)), [['old', 'new']]);
});

test('[R7] a delay of 0 means a near-immediate second look, not none', async () => {
  await fresh(0);
  const { id, page } = await watchShowing('value A', 'old');
  await sendPlainJob(await jobFor(id));
  await checksAfter(id, 1);
  await waitForPlainQueueEmpty();
  assert.equal(await requestCount(page), 2);
  assert.deepEqual(pairs(await changesOf(id)), [['old', 'value A']]);
});

test('[R7] the longest delay, 900, is accepted and the second look waits', async () => {
  await fresh(900);
  const { id, page } = await watchShowing('new', 'old');
  await sendPlainJob(await jobFor(id));
  await requestSeen(page);
  await onlyDelayed(1);
  await sleep(15_000);
  await onlyDelayed(1);
  assert.equal(await requestCount(page), 1);
  assert.deepEqual(await checksOf(id), []);
  assert.equal((await inspect('check-worker')).State.Status, 'running');
  await purge();
});

for (const [name, value] of [['negative', '-1'], ['above 900', '901'], ['not a whole number', '1.5'], ['not a number', 'soon']]) {
  test(`[R7] the check worker refuses to start when ${SETTING} is ${name}, and takes no job`, async () => {
    await quiet();
    await stopWorker();
    await resetState();
    await purge();
    const { id, page } = await watchShowing('kept', 'kept');
    try {
      await createWorker(value);
      await waitFor('the check worker to exit with an error', async () => {
        const state = (await inspect('check-worker')).State;
        if (state.Status === 'running' && (await logs('check-worker')).includes('Worker started')) {
          assert.fail(`the check worker started with ${SETTING}=${value}`);
        }
        return state.Status === 'exited' && state.ExitCode !== 0;
      }, 60_000);
      assert.ok((await logs('check-worker')).includes(SETTING), 'the error does not name the setting');
      await sendPlainJob(await jobFor(id));
      await sleep(5000);
      assert.deepEqual(await checksOf(id), [], 'a job was handled');
      assert.equal(await requestCount(page), 0);
    } finally {
      // A worker that did start must not take the job of a later test.
      await composeOk(['stop', 'check-worker'], { files: withShop() });
    }
    await createWorker(SHORT);
    await checksAfter(id, 1, 90_000);
    running = SHORT;
  });
}

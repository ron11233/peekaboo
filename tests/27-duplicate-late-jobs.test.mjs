// Duplicate or late jobs and a second scheduler do no harm (ticket #14). The stack is the one of the
// scheduler tests. The scheduler service stays stopped: tests send plain-check jobs themselves, or run
// the scheduler on demand. The check worker runs only for the tests that need it.
//
// To act between a page load and the save, a test locks the row first, waits until the app is waiting
// for that lock, and only then releases it.
//
// R1  the result is saved in one transaction that locks the job, then the Watch, and uses the status
//     read under it; the execution's new status is saved with the Check or not at all
// R2  an execution older than one of the same job that has finished records nothing and makes no
//     Change, compared to the microsecond, and its job is deleted; a first look is dropped before the
//     page is read; a finished execution delivered again is dropped
// R3  only an execution that finished counts as newer
// R4  a Baseline that changed while the page was loading gives a second look, not an "unchanged" Check
// R6  a job delivered twice has one effect
// R7  a first look more than 15 minutes old loads no page, records nothing, is logged and deleted;
//     a younger one is handled
// R8  a second look is finished however old it is
// R9  two schedulers send one job per due Watch, and a run skips Watches another run holds
// R10 a send gives up after about 5 seconds, and the due time does not move
// R11 a worker frozen mid-save loses its lock after about 30 seconds, and works again once unfrozen
// R12 the app sets that limit on its own database connections (API, scheduler and migrations too), not
//     on the database server, and a process keeps working after the limit ended its transaction
// R13 deleting a Watch during a first look, second look or first Check leaves nothing behind
//
// Not repeated here: unique Checks (23-scheduler R15) and the 120 s visibility timeout of both queues
// (23-scheduler R14, 18-first-check R11).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { assertStatus, request, signIn } from './auth-helpers.mjs';
import {
  ROOT, cleanEnv, cleanup, compose, composeArgs, composeOk, inspect, logs, sleep, sql, trySql, waitFor,
  waitForHealth, withSettings,
} from './helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, closeQueueClient, createWatchOn, html, sendJob, setPage, shopRequests,
  startFirstCheckStack, waitForQueueEmpty, watchRow, watchView, withShop,
} from './first-check-helpers.mjs';
import {
  checksOf, clearSchedulerRecord, closeSchedulerQueueClient, createJobOf, dueText, executionDue, executionFor,
  idOf, insertDueSeries, insertWatch, jobIdOf, plainQueueCounts, plainQueueUrl, plannedOf, resetState,
  runSchedulerOk, sameInstant, sendPlainJob, takeJobs, waitForPlainQueueEmpty, watchOfMessage,
} from './scheduler-helpers.mjs';

// A setting from the developer's shell must not change what the tests see.
delete process.env.SECOND_LOOK_DELAY_SECONDS;

const SECOND_LOOK_SECONDS = 3;

// Only to empty the queue between tests: a delayed or failed job cannot be taken off it.
const sqs = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  useQueueUrlAsEndpoint: false,
});
const purge = async () =>
  sqs.send(new PurgeQueueCommand({ QueueUrl: await plainQueueUrl() }), { abortSignal: AbortSignal.timeout(20_000) });

// The stack -------------------------------------------------------------------------------------

let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await startFirstCheckStack();
    await composeOk(['stop', 'scheduler', 'check-worker'], { files: withShop() });
    // A long poll that the stopped worker left open would still take the next job.
    await sleep(PLAIN_POLL_LEFTOVER);
  })());

// How many check workers run; undefined after a failed change.
let running = 0;

async function setWorkers(count) {
  if (running === count) return;
  const before = running;
  running = undefined;
  if (count === 0) {
    await composeOk(['stop', 'check-worker'], { files: withShop() });
    // The stopped worker may have left a long poll open, which would still take the next job.
    await sleep(PLAIN_POLL_LEFTOVER);
  } else {
    await withSettings('check-worker', { SECOND_LOOK_DELAY_SECONDS: String(SECOND_LOOK_SECONDS) }, (files) =>
      composeOk(['up', '-d', '--no-deps', '--scale', `check-worker=${count}`, 'check-worker'], { files: withShop(files) }));
    await waitFor(`${count} check worker(s) to start`, async () =>
      (await logs('check-worker')).split('\n').filter((line) => line.includes('Worker started')).length >= count, 90_000);
    // So may a worker that was just removed: wait before the next job is sent.
    if (before === undefined || before > count) await sleep(PLAIN_POLL_LEFTOVER);
    // Proof that jobs are taken, so that no test's job waits while a worker still starts.
    const warm = await insertWatch({ address: (await setPage(shop('warm'))).address, baseline: 'warm' });
    await sendPlainJob(await jobFor(warm));
    await waitFor('a worker to record a Check', async () => (await checksOf(warm)).length === 1, 90_000);
    await sql(`delete from watches where ${idOf(warm)}`);
  }
  running = count;
}

// No Watches, no jobs, no claimed minute, and this many check workers.
async function fresh(workers = 1) {
  await quiet();
  await resetState();
  await purge();
  await setWorkers(workers);
}

// Row locks held by the test ---------------------------------------------------------------------

const holders = new Set();

// A transaction of the test's own that holds one row until `release`, which can first run more SQL.
const holdRow = (table, id, strength = 'for update') =>
  holdLock(`select 'lock-held' from ${table} where id = '${id}' ${strength};`);

// The same for any statements that take locks and then print 'lock-held'.
async function holdLock(statements) {
  const child = spawn('docker', composeArgs(
    ['exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -tA'],
  ), { cwd: ROOT, env: cleanEnv() });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const closed = new Promise((resolve) => child.on('close', resolve));
  let open = true;
  const finish = async (last) => {
    if (!open) return;
    open = false;
    holders.delete(abort);
    child.stdin.end(`${last}\n`);
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const code = await closed;
    clearTimeout(timer);
    assert.equal(code, 0, `the locking transaction failed: ${output}`);
  };
  const abort = () => finish('rollback;').catch(() => {});
  holders.add(abort);
  child.stdin.write(`begin;\n${statements}\n`);
  try {
    await waitFor('the lock to be held', async () => output.includes('lock-held'), 30_000);
  } catch (error) {
    await abort();
    throw error;
  }
  return { release: (more = '') => finish(`${more};\ncommit;`), abort };
}

// Sessions of the database that wait for a lock.
const lockWaiters = async () => Number((await sql(
  `select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]);
const waitForLockWaiters = (count) =>
  waitFor(`${count} session(s) waiting for a lock`, async () => (await lockWaiters()) >= count, 30_000);

const rowIsFree = async (table, id) => (await sql(
  `select count(*) from (select 1 from ${table} where id = '${id}' for update skip locked) free`))[0] === '1';

after(async () => {
  for (const abort of [...holders]) await abort();
  await compose(['unpause', 'check-worker', 'api', 'localstack'], { files: withShop() }).catch(() => {});
  closeQueueClient();
  closeSchedulerQueueClient();
  sqs.destroy();
  await cleanup();
});

// Watches, jobs and results ----------------------------------------------------------------------

const shop = (value) => html(`<span id="t">${value}</span>`);

// An Active Watch on a new fake page that shows `value`, with the Baseline given.
async function watchShowing(value, baseline, options = {}) {
  const page = await setPage(shop(value));
  const id = await insertWatch({ address: page.address, baseline, ...options });
  return { id, page };
}
// Setting a page again also starts its count of requests from zero.
const flip = (page, value) => setPage(shop(value), { path: page.path });
const requestCount = async (page) => (await shopRequests(page.path)).length;
const waitForRead = (page) =>
  waitFor(`${page.path} to be read`, async () => (await requestCount(page)) >= 1, 30_000);

// Times as the database writes them, with microseconds.
const timeText = async (expression) => (await sql(`select to_json(${expression}) #>> '{}'`))[0];
const dueAgo = (interval) => timeText(`now() - interval '${interval}'`);
const shifted = (time, interval) => timeText(`'${time}'::timestamptz + interval '${interval}'`);

const jobFor = (id) => executionFor(id);
// The message of the Watch's execution due at `dueAt`: the one it has at that time, made ready to send
// if it is planned, or a new one.
async function firstLook(id, dueAt) {
  const job = await createJobOf(id);
  const [existing] = await sql(`select row_to_json(e) from job_executions e
    where job_id = '${job}' and scheduled_at = '${dueAt}'::timestamptz`);
  if (existing) {
    const { id: executionId, attempt, status } = JSON.parse(existing);
    if (status === 'pending' || status === 'retrying') {
      await sql(`update job_executions set status = 'queued' where id = '${executionId}'`);
    }
    return { executionId, attempt };
  }
  const [made] = await sql(`insert into job_executions (job_id, user_id, scheduled_at, status)
    select id, user_id, '${dueAt}'::timestamptz, 'queued' from jobs where id = '${job}' returning id`);
  return { executionId: made, attempt: 1 };
}
const secondLook = async (id, dueAt) => ({ ...(await firstLook(id, dueAt)), step: 2 });

// Sends the job and waits until nothing is left on the queue, a second look included.
async function deliver(job, timeout = 45_000) {
  await sendPlainJob(job);
  await waitForPlainQueueEmpty(timeout);
}

async function changesOf(id) {
  const rows = await sql(`select row_to_json(c) from changes c where watch_id = '${id}' order by created_at`);
  return rows.map((row) => JSON.parse(row));
}
const pairs = (changes) => changes.map((change) => [change.old_value, change.new_value]);
const results = (checks) => checks.map((check) => [check.result, check.value]);
const baselineOf = async (id) => (await watchRow(id)).baseline;

async function assertDueTimes(id, expected, message) {
  const checks = await checksOf(id);
  assert.equal(checks.length, expected.length, `${message}: ${JSON.stringify(checks.map((check) => check.due_at))}`);
  for (const [index, time] of expected.entries()) {
    assert.ok(await sameInstant(checks[index].due_at, time), `${message}: due_at ${checks[index].due_at} is not ${time}`);
  }
}

const errorLines = async (service) => (await logs(service)).split('\n').filter((line) => line.includes('ERROR'));

// Duplicate and outdated jobs --------------------------------------------------------------------

test('[R2] an "unchanged" first look not newer than the last one used records nothing, to the microsecond', async () => {
  await fresh();
  const { id, page } = await watchShowing('same', 'same');
  const base = await timeText(`date_trunc('second', now()) - interval '5 minutes'`);
  const older = await shifted(base, '100 microseconds');
  const used = await shifted(base, '200 microseconds');
  const newer = await shifted(base, '300 microseconds');

  await deliver(await firstLook(id, used));
  await assertDueTimes(id, [used], 'the first job was not recorded');

  for (const [name, dueAt] of [['100 microseconds older', older], ['1 minute older', await shifted(base, '-1 minute')]]) {
    await flip(page, 'same');
    await deliver(await firstLook(id, dueAt));
    assert.equal(await requestCount(page), 0, `${name}: an outdated first look is dropped before the page is read`);
    await assertDueTimes(id, [used], `a job that is ${name} was recorded`);
  }

  await deliver(await firstLook(id, newer));
  await assertDueTimes(id, [used, newer], 'a job newer by microseconds was not recorded');

  // Without its Check (old Checks are deleted one day), the execution's status stops the same job.
  await sql(`delete from checks where watch_id = '${id}'`);
  await flip(page, 'same');
  await deliver(await firstLook(id, newer));
  assert.equal(await requestCount(page), 0, 'the repeated job read the page');
  await assertDueTimes(id, [], 'a job equal to the last one used was recorded');
});

test('[R2] a second look not newer than the last one used records nothing and makes no Change', async () => {
  await fresh();
  const { id, page } = await watchShowing('B', 'A');
  const used = await dueAgo('5 minutes');
  const older = await shifted(used, '-1 minute');
  await deliver(await secondLook(id, used));
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']]);

  const unchangedAfter = async (message) => {
    assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']], `${message}: a Change was made`);
    assert.equal(await baselineOf(id), 'B', `${message}: the Baseline moved`);
  };

  await flip(page, 'C');
  await deliver(await secondLook(id, older));
  assert.equal(await requestCount(page), 1, 'the outdated job was not handled');
  await unchangedAfter('an older second look');
  await assertDueTimes(id, [used], 'an older second look was recorded');

  // An outdated first look is dropped before the page is read.
  await flip(page, 'C');
  await deliver(await firstLook(id, await shifted(used, '-2 minutes')));
  assert.equal(await requestCount(page), 0, 'the outdated first look read the page');
  await unchangedAfter('an older first look');
  await assertDueTimes(id, [used], 'an older first look was recorded');

  await sql(`delete from checks where watch_id = '${id}'`);
  await flip(page, 'C');
  await deliver(await secondLook(id, used));
  assert.equal(await requestCount(page), 0, 'the repeated job read the page');
  await unchangedAfter('a second look equal to the last one used');
  await assertDueTimes(id, [], 'a second look equal to the last one used was recorded');

  const newer = await shifted(used, '1 microsecond');
  await deliver(await secondLook(id, newer));
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B'], ['B', 'C']], 'a newer job was ignored');
  await assertDueTimes(id, [newer], 'the newer job was not recorded');
});

test('[R2][R3] a job that records nothing because its Watch is no longer Active does not become the last one used', async () => {
  await fresh();
  const { id, page } = await watchShowing('same', 'same');
  const latest = await dueAgo('2 minutes');
  const middle = await shifted(latest, '-1 minute');
  const earliest = await shifted(latest, '-2 minutes');

  // The Watch stops being Active while the latest job waits to save.
  const holder = await holdRow('watches', id);
  try {
    await sendPlainJob(await secondLook(id, latest));
    await waitForLockWaiters(1);
    await holder.release(`update watches set status = 'broken' where ${idOf(id)}`);
  } finally {
    await holder.abort();
  }
  await waitForPlainQueueEmpty(45_000);
  await assertDueTimes(id, [], 'a Watch that is not Active got a Check');

  await sql(`update watches set status = 'active' where ${idOf(id)}`);
  await flip(page, 'same');
  await deliver(await firstLook(id, middle));
  await assertDueTimes(id, [middle], 'the job that recorded nothing moved "last used"');

  await flip(page, 'same');
  await deliver(await firstLook(id, earliest));
  assert.equal(await requestCount(page), 0, 'the outdated job read the page');
  await assertDueTimes(id, [middle], 'a job older than the last one used was recorded');
});

test('[R6] a differing first-look job delivered twice leaves one Check and one Change', async () => {
  await fresh();
  const { id } = await watchShowing('B', 'A');
  const job = await jobFor(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await waitForPlainQueueEmpty(60_000);
  await assertDueTimes(id, [await executionDue(job.executionId)], 'not exactly one Check');
  assert.deepEqual(results(await checksOf(id)), [['changed', 'B']]);
  assert.deepEqual(pairs(await changesOf(id)), [['A', 'B']]);
  assert.equal(await baselineOf(id), 'B');
});

// The save ----------------------------------------------------------------------------------------

test('[R1] an "unchanged" first look waits for a lock on the Watch before it saves', async () => {
  await fresh();
  const { id, page } = await watchShowing('same', 'same');
  // This lock lets a Check be inserted, but not the Watch be locked or changed.
  const holder = await holdRow('watches', id, 'for no key update');
  try {
    await sendPlainJob(await jobFor(id));
    await waitForRead(page);
    await sleep(3000);
    assert.deepEqual(await checksOf(id), [], 'a result was saved while the Watch was locked');
    await holder.release();
  } finally {
    await holder.abort();
  }
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(results(await checksOf(id)), [['unchanged', 'same']]);
});

test('[R1] a Watch that becomes Broken while an "unchanged" first look waits to save records nothing', async () => {
  await fresh();
  const { id } = await watchShowing('same', 'same');
  const holder = await holdRow('watches', id);
  try {
    await sendPlainJob(await jobFor(id));
    await waitForLockWaiters(1);
    await holder.release(`update watches set status = 'broken' where ${idOf(id)}`);
  } finally {
    await holder.abort();
  }
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await checksOf(id), []);
});

test('[R4] a Baseline that changed while the page was loading gives a second look instead of an "unchanged" Check', async () => {
  await fresh();
  const { id, page } = await watchShowing('A', 'A');
  const job = await jobFor(id);
  const holder = await holdRow('watches', id);
  try {
    await sendPlainJob(job);
    await waitForLockWaiters(1);
    await holder.release(`update watches set baseline = 'new', observed_value = 'new' where ${idOf(id)}`);
  } finally {
    await holder.abort();
  }
  await waitForPlainQueueEmpty(60_000);
  assert.equal(await requestCount(page), 2, 'there was no second look');
  assert.deepEqual(results(await checksOf(id)), [['changed', 'A']]);
  await assertDueTimes(id, [await executionDue(job.executionId)], 'the second look has another due time');
  assert.deepEqual(pairs(await changesOf(id)), [['new', 'A']]);
  assert.equal(await baselineOf(id), 'A');
});

test('[R1][R3] when the execution cannot be marked succeeded, an "unchanged" first look saves no Check and its job stays', async () => {
  await fresh();
  const { id, page } = await watchShowing('same', 'same');
  const job = await jobFor(id);
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$
      begin if new.status = 'succeeded' then raise exception 'zz refused'; end if; return new; end $$;
    create trigger zz_refuse before update on job_executions for each row execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await waitForRead(page);
    await sleep(4000);
    assert.deepEqual(await checksOf(id), [], 'the Check was saved although the execution could not be updated');
    const { waiting, inFlight } = await plainQueueCounts();
    assert.equal(waiting + inFlight, 1, 'the failed job was deleted');
  } finally {
    await trySql('drop trigger if exists zz_refuse on job_executions; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await waitFor('the Check', async () => (await checksOf(id)).length === 1, 30_000);
  // The failed job would only come back after the visibility timeout.
  await purge();
});

test('[R1][R2] with two workers saving at once, the older job sees what the newer one saved under the lock', async () => {
  // The next test goes back to the number of workers it needs.
  await fresh(2);
  const { id } = await watchShowing('same', 'same');
  const newer = await dueAgo('3 minutes');
  const older = await shifted(newer, '-1 minute');
  const holder = await holdRow('watches', id);
  try {
    // The newer job waits for the lock first, so it also gets it first.
    await sendPlainJob(await firstLook(id, newer));
    await waitForLockWaiters(1);
    await sendPlainJob(await firstLook(id, older));
    await waitForLockWaiters(2);
    await holder.release();
  } finally {
    await holder.abort();
  }
  await waitForPlainQueueEmpty(45_000);
  await assertDueTimes(id, [newer], 'the older job was recorded too');
});

// Late jobs ---------------------------------------------------------------------------------------

test('[R7][R8] a first look more than 15 minutes old reads no page and records nothing; a younger one and an old second look are handled', async () => {
  await fresh();
  const young = await watchShowing('same', 'same');
  const late = await watchShowing('same', 'same');
  const lateDiffering = await watchShowing('new', 'old');
  const oldSecond = await watchShowing('new', 'old');
  const youngDue = await dueAgo('14 minutes 45 seconds');
  await sendPlainJob(await firstLook(young.id, youngDue));
  late.job = await firstLook(late.id, await dueAgo('15 minutes 5 seconds'));
  await sendPlainJob(late.job);
  lateDiffering.job = await firstLook(lateDiffering.id, await dueAgo('3 hours'));
  await sendPlainJob(lateDiffering.job);
  const oldDue = await dueAgo('2 hours');
  await sendPlainJob(await secondLook(oldSecond.id, oldDue));
  await waitForPlainQueueEmpty(60_000);

  await assertDueTimes(young.id, [youngDue], 'a first look just under 15 minutes old was not handled');
  await assertDueTimes(oldSecond.id, [oldDue], 'an old second look was not finished');
  assert.deepEqual(pairs(await changesOf(oldSecond.id)), [['old', 'new']]);

  const output = await logs('check-worker');
  for (const { id, page, job } of [late, lateDiffering]) {
    assert.equal(await requestCount(page), 0, 'the page of a late job was read');
    assert.deepEqual(await checksOf(id), [], 'a late job was recorded');
    assert.deepEqual(await changesOf(id), []);
    assert.ok(output.includes(job.executionId), 'the skipped job was not logged with its execution');
    assert.equal((await sql(`select status from job_executions where id = '${job.executionId}'`))[0], 'skipped');
  }
});

// Deleting a Watch during a Check -----------------------------------------------------------------

// Deletes the Watch after its page was read and before the result is saved. `send` queues the job.
async function deleteWhileSaving(id, send) {
  const holder = await holdRow('watches', id);
  try {
    await send();
    await waitForLockWaiters(1);
    await holder.release(`delete from watches where ${idOf(id)}`);
  } finally {
    await holder.abort();
  }
}

async function assertGoneQuietly(id, service, errorsBefore, waitForEmpty) {
  await sleep(3000);
  assert.deepEqual((await errorLines(service)).slice(errorsBefore), [], `${service} logged an error`);
  // A job that failed would stay on the queue for the visibility timeout.
  await waitForEmpty(30_000);
  assert.equal(await watchRow(id), undefined, 'the Watch is back');
  assert.deepEqual(await checksOf(id), []);
  assert.deepEqual(await changesOf(id), []);
}

for (const [name, value, jobOf] of [['an "unchanged" first look', 'old', firstLook], ['a second look', 'new', secondLook]]) {
  test(`[R13] a Watch deleted between the page load and the save of ${name} leaves nothing and the job is deleted`, async () => {
    await fresh();
    const { id, page } = await watchShowing(value, 'old');
    const job = await jobOf(id, await dueText(id));
    const errors = (await errorLines('check-worker')).length;
    await deleteWhileSaving(id, () => sendPlainJob(job));
    await assertGoneQuietly(id, 'check-worker', errors, waitForPlainQueueEmpty);
    assert.equal(await requestCount(page), 1, 'the page was not read once');
  });
}

test('[R13] a Watch deleted between the page load and the save of its first Check leaves nothing and the job is deleted', async () => {
  await fresh();
  const { id, page } = await watchShowing('value', null, { status: 'pending', observed: null, due: null });
  const errors = (await errorLines('worker')).length;
  await deleteWhileSaving(id, () => sendJob(id));
  await assertGoneQuietly(id, 'worker', errors, waitForQueueEmpty);
  assert.equal(await requestCount(page), 1, 'the page was not read once');
});

// Two schedulers and a frozen queue ----------------------------------------------------------------

const dueTimes = () => sql(`select id || ' ' || next_due_at from (${watchView('true')}) v order by id`);
// The Watches of the jobs on the queue, taking them off it.
const jobIds = async () =>
  (await Promise.all((await takeJobs()).map((body) => watchOfMessage(JSON.parse(body))))).sort();
const dueCount = async () => (await sql(`select count(*) from (${watchView('true')}) v where next_due_at <= now()`))[0];

test('[R9] two scheduler runs started together send exactly one job per due Watch', async () => {
  await fresh(0);
  await takeJobs();
  const ids = await insertDueSeries(40);
  // The executions stay locked until both runs are at work, so that neither can finish before the other starts.
  const holder = await holdLock(`lock table job_executions in exclusive mode;\nselect 'lock-held';`);
  let finished = 0;
  let runs = [];
  try {
    runs = [runSchedulerOk(), runSchedulerOk()].map((run) => run.finally(() => (finished += 1)));
    const settled = Promise.allSettled(runs);
    await waitFor('each run to be waiting for the executions or done', async () => finished + (await lockWaiters()) >= 2, 90_000);
    await holder.release();
    await settled;
  } finally {
    await holder.abort();
  }
  await Promise.all(runs);
  assert.deepEqual(await jobIds(), [...ids].sort());
  assert.equal(await dueCount(), '0');
});

test('[R9] a run skips the Watches that another run holds, and sends the others without waiting', async () => {
  await fresh(0);
  await takeJobs();
  const ids = await insertDueSeries(25);
  const before = await dueTimes();
  // The first run talks to a queue inside its own container that never answers, so it holds its batch,
  // until the database ends its idle transaction after 30 seconds.
  const blackHole = `node -e "require('net').createServer(() => {}).listen(9999)" & sleep 1; exec npm run scheduler:once`;
  let firstDone = false;
  const first = compose(
    ['run', '--rm', '--no-deps', '-T', '-e', 'SQS_ENDPOINT=http://127.0.0.1:9999', 'scheduler', 'sh', '-c', blackHole],
    { files: withShop(), timeout: 150_000 },
  ).finally(() => (firstDone = true));
  try {
    await waitFor('the first run to hold its batch', async () => (await sql(
      `select count(*) from pg_stat_activity where datname = current_database() and state = 'idle in transaction'`))[0] === '1', 60_000);
    // As the run of the next minute.
    await clearSchedulerRecord();
    await runSchedulerOk();
    assert.equal(firstDone, false, 'the second run waited for the first');
    assert.deepEqual(await jobIds(), ids.slice(10).sort(), 'not exactly the Watches that nobody held');
  } finally {
    await first;
  }
  const held = new Set(ids.slice(0, 10));
  const unmoved = (await dueTimes()).filter((row) => before.includes(row)).map((row) => row.split(' ')[0]);
  assert.deepEqual(unmoved.sort(), [...held].sort(), 'the held Watches moved, or others did not');
});

// Runs the scheduler once and notes when each of these IDs is first named in its output.
function timedRun(ids) {
  return new Promise((resolve) => {
    const child = spawn('docker', composeArgs(
      ['run', '--rm', '--no-deps', '-T', 'scheduler', 'npm', 'run', 'scheduler:once'], withShop(),
    ), { cwd: ROOT, env: cleanEnv() });
    const seen = new Map();
    let output = '';
    const read = (chunk) => {
      output += chunk;
      for (const id of ids) if (!seen.has(id) && output.includes(id)) seen.set(id, Date.now());
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, times: [...seen.values()].sort((a, b) => a - b) });
    });
  });
}

test('[R10] with the queue frozen each send gives up after about 5 seconds and no due time moves', async () => {
  await fresh(0);
  await takeJobs();
  const ids = await insertDueSeries(3);
  const before = await dueTimes();
  // The scheduler names the execution it could not send.
  const executions = await Promise.all(ids.map(async (id) => (await sql(`select ${plannedOf(id)}`))[0]));
  await composeOk(['pause', 'localstack'], { files: withShop() });
  let result;
  try {
    result = await timedRun(executions);
  } finally {
    await composeOk(['unpause', 'localstack'], { files: withShop() });
  }
  assert.equal(result.code, 0, `the run did not end by itself: ${result.output.slice(-2000)}`);
  assert.equal(result.times.length, 3, `not every failed send was reported: ${result.output.slice(-2000)}`);
  for (const index of [1, 2]) {
    const gap = result.times[index] - result.times[index - 1];
    assert.ok(gap >= 3500 && gap <= 8000, `a send gave up after ${gap} ms, not about 5 s`);
  }
  assert.deepEqual(await dueTimes(), before, 'a due time moved although nothing was sent');

  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  // A frozen send may arrive late, after the thaw.
  await purge();
  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.deepEqual(await jobIds(), [...ids].sort(), 'with the queue back the Watches were not sent');
});

// The idle transaction limit ------------------------------------------------------------------------

// Freezes a service while it waits for a row, then releases the row: the service's transaction now
// holds it and does nothing. Expects the database to end that transaction after about 30 seconds.
// `body` starts the work that locks the row, and runs while the row is still held by the test.
async function assertLockLostWhenFrozen(service, table, id, body) {
  const holder = await holdRow(table, id);
  let paused = false;
  try {
    await body();
    await waitForLockWaiters(1);
    await composeOk(['pause', service], { files: withShop() });
    paused = true;
    const released = Date.now();
    await holder.release();
    await sleep(2000);
    assert.equal(await rowIsFree(table, id), false, `the frozen ${service} does not hold the row`);
    await sleep(20_000 - (Date.now() - released));
    assert.equal(await rowIsFree(table, id), false, 'the transaction was ended after less than 20 s');
    await waitFor(`the frozen ${service} to lose its lock`, () => rowIsFree(table, id), 45_000 - (Date.now() - released));
  } finally {
    await holder.abort();
    if (paused) await composeOk(['unpause', service], { files: withShop() });
  }
}

test('[R11][R12] a check worker frozen mid-save loses its lock after about 30 seconds, and works again once unfrozen', async () => {
  await fresh();
  const { id } = await watchShowing('B', 'A');
  const job = await secondLook(id, await dueText(id));
  const startedAt = (await inspect('check-worker')).State.StartedAt;
  await assertLockLostWhenFrozen('check-worker', 'watches', id, () => sendPlainJob(job));
  assert.deepEqual(await checksOf(id), [], 'part of the ended transaction was saved');
  assert.deepEqual(await changesOf(id), []);
  assert.equal(await baselineOf(id), 'A');

  const next = await watchShowing('fine', 'fine');
  await sendPlainJob(await jobFor(next.id));
  await waitFor('the unfrozen worker to record a Check', async () => (await checksOf(next.id)).length === 1, 60_000);
  const { State } = await inspect('check-worker');
  assert.equal(State.Status, 'running');
  assert.equal(State.StartedAt, startedAt, 'the worker was restarted');
  // The failed job would only come back after the visibility timeout.
  await purge();
});

test('[R12] the API frozen mid-transaction loses its lock after about 30 seconds, and serves requests once unfrozen', async () => {
  await fresh(0);
  const session = await signIn();
  const page = await setPage(shop('value'));
  const startedAt = (await inspect('api')).State.StartedAt;
  const create = () => request('POST', '/watches', {
    body: { pageAddress: page.address, selector: '#t', alternativeSelectors: [] },
    headers: { authorization: `Bearer ${session.accessToken}` },
  });
  let interrupted;
  // Creating a Watch locks the User's row.
  await assertLockLostWhenFrozen('api', 'users', session.userId, async () => {
    interrupted = create().catch((error) => ({ status: 0, text: String(error) }));
  });
  const answer = await interrupted;
  assert.ok(answer.status >= 500 && answer.status < 600,
    `the request whose transaction was ended: ${answer.status} ${answer.text.slice(0, 500)}`);
  await waitForHealth(200, 30_000);
  assert.ok(await createWatchOn(session, page.address));
  assert.deepEqual(await sql(`select count(*) from watches where user_id = '${session.userId}'`), ['1']);
  assert.equal((await inspect('api')).State.StartedAt, startedAt, 'the API was restarted');
  await waitForQueueEmpty();
});

test('[R12] the scheduler whose batch the limit ended loses its locks, keeps running and sends the Watches later', async () => {
  await fresh(0);
  await takeJobs();
  const ids = await insertDueSeries(10);
  const before = await dueTimes();
  const freeRows = async () => Number((await sql(
    `select count(*) from (select 1 from job_executions where status = 'pending' for update skip locked) free`))[0]);
  let paused = false;
  try {
    // With the queue frozen, 10 sends of 5 s each keep one transaction idle for about 50 s.
    await composeOk(['pause', 'localstack'], { files: withShop() });
    paused = true;
    await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'scheduler'], { files: withShop() });
    const startedAt = (await inspect('scheduler')).State.StartedAt;
    await waitFor('the scheduler to hold its batch', async () => (await sql(
      `select count(*) from pg_stat_activity where datname = current_database() and state = 'idle in transaction'`))[0] === '1', 120_000);
    // Without the limit the locks stay until the last send has failed, about 50 s.
    await waitFor('the scheduler to lose its locks', async () => (await freeRows()) === ids.length, 42_000);
    assert.deepEqual(await dueTimes(), before, 'a due time moved although nothing was sent');

    await composeOk(['unpause', 'localstack'], { files: withShop() });
    paused = false;
    await waitFor('a later run to send the Watches', async () =>
      (await dueCount()) === '0', 180_000);
    const sent = new Set(await jobIds());
    assert.ok(ids.every((id) => sent.has(id)), 'not every Watch got a job');
    const { State } = await inspect('scheduler');
    assert.equal(State.Status, 'running');
    assert.equal(State.StartedAt, startedAt, 'the scheduler was restarted');
  } finally {
    if (paused) await composeOk(['unpause', 'localstack'], { files: withShop() });
    await composeOk(['stop', 'scheduler'], { files: withShop() });
  }
});

test('[R12] migrations run with the 30 second limit, and the database server itself has none', async () => {
  await quiet();
  // A migration that only reports the limit and fails, so that nothing is kept. It is written inside
  // a throwaway container, never into the repository.
  const probe = `export class ZzProbe9999999999999 {
    name = 'ZzProbe9999999999999';
    async up(queryRunner) {
      const [row] = await queryRunner.query('show idle_in_transaction_session_timeout');
      throw new Error('probe-limit=' + row.idle_in_transaction_session_timeout + ';');
    }
    async down() {}
  }`;
  const result = await compose(
    ['run', '--rm', '--no-deps', '-T', '-e', `PROBE=${probe}`, 'migrate', 'sh', '-c',
      'printf "%s" "$PROBE" > dist/migrations/9999999999999-ZzProbe.js && npm run migration:run'],
    { files: withShop(), timeout: 120_000 },
  );
  assert.match(result.output, /probe-limit=[^;]*;/, `the probe migration did not run: ${result.output.slice(-2000)}`);
  assert.equal(/probe-limit=([^;]*);/.exec(result.output)[1], '30s');
  assert.deepEqual(await sql('show idle_in_transaction_session_timeout'), ['0'], 'the server setting was changed');
});

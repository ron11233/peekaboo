// The scheduler runs a Check on each due Watch (ticket #12). The stack is the one of the first Check
// tests (API, queue, fake shop) plus the scheduler and the check worker. Tests stop both services and
// run the scheduler on demand (`docker compose run --rm scheduler npm run scheduler:once`). They make
// Watches Active and due with SQL.
//
// R1  a run claims the current calendar minute (table scheduler_runs, database time): only one run
//     per minute proceeds
// R2  due Active Watches are sent oldest first in batches of 10; Pending, Broken and not-yet-due Watches get no job
// R3  a row locked by another transaction is skipped, and the others are still sent
// R4  the next due time (of the Watch's page-check job: its next planned execution) is set only for
//     Watches whose job was sent: due + 15 minutes on a grid, the first slot after now; with the queue
//     unreachable nothing changes and a whole failed batch stops the run
// R5  a job is {"executionId","attempt"}; its execution keeps the original due time, to the microsecond
// R6  a Check equal to the Baseline is recorded once as "unchanged" and the job is deleted
// R7  a job for a Watch that is gone, Pending or Broken records nothing and is deleted
// R8  tests can run the scheduler on demand and make a Watch due now
// R9  an unreadable page records one "failed" Check and the job is deleted
// R10 the same job delivered twice leaves one Check
// R11 the real scheduler service Checks a due Watch within about 70 seconds
// R12 the scheduler and the check worker refuse to start without a valid PLAIN_CHECK_QUEUE_URL
// R13 the plain-check queue exists again after LocalStack restarts
// R14 the one-command start runs the scheduler and the check worker and has the queue ready
// R15 the checks table: unique on Watch and due time, results unchanged, changed and failed, erased with the Watch
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { cleanup, composeOk, inspect, logs, sleep, sql, trySql, waitFor, withSettings } from './helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, closeQueueClient, html, setPage, startFirstCheckStack, watchView, withServiceSettings, withShop,
} from './first-check-helpers.mjs';
import {
  ago, checksOf, clearSchedulerRecord, closeSchedulerQueueClient, dueText, executionDue, executionFor, idOf,
  insertDueSeries, insertWatch, lockWatch, plainQueueAttributes, plainQueueUrl, purgePlainQueue, resetState, runScheduler,
  runSchedulerOk, sameInstant, sendPlainJob, takeJobs, waitForPlainQueueEmpty, watchOfMessage, withinOneMinute,
} from './scheduler-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());

// The scheduler and the check worker stopped, so that the tests alone decide when jobs are sent and read.
let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await started();
    await composeOk(['stop', 'scheduler', 'check-worker'], { files: withShop() });
    // A long poll that the stopped worker left open would still take the next job.
    await sleep(PLAIN_POLL_LEFTOVER);
  })());

let busyStack;
const busy = () =>
  (busyStack ??= (async () => {
    await quiet();
    await composeOk(['start', 'check-worker'], { files: withShop() });
  })());

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  await cleanup();
});

// A state with no Watches, no claimed minute and no jobs, and the scheduler and worker stopped.
async function fresh() {
  await quiet();
  await resetState();
  // Purged, not taken: a run also sends, delayed, the next executions due within its look-ahead.
  await purgePlainQueue();
}

// The jobs, each with the Watch it is for.
const jobsOf = (bodies) =>
  Promise.all(bodies.map(async (body) => {
    const job = JSON.parse(body);
    return { ...job, watchId: await watchOfMessage(job) };
  }));
// The Watch's next due time: of its planned execution.
const next = async (id) => (await dueText(id)) ?? null;

test('[R14] the one-command start runs the scheduler and the check worker, and has the plain-check queue ready', async () => {
  await started();
  for (const service of ['scheduler', 'check-worker']) {
    assert.equal((await inspect(service)).State.Status, 'running', `${service} is not running`);
  }
  assert.match(await plainQueueUrl(), /plain-check$/);
  assert.equal((await plainQueueAttributes()).VisibilityTimeout, '120');
});

test('[R1][R8] a run claims the minute: a second run in the same minute sends nothing, and after clearing the record a run proceeds', async () => {
  await fresh();
  const facts = await withinOneMinute(async () => {
    await fresh();
    const first = await insertWatch();
    await runSchedulerOk();
    const afterFirst = await jobsOf(await takeJobs());
    const claimed = (await sql(`select last_minute = date_trunc('minute', now()) from scheduler_runs`))[0];
    const second = await insertWatch();
    const secondDue = await dueText(second);
    await runSchedulerOk();
    const afterSecond = await jobsOf(await takeJobs());
    const secondUntouched = (await next(second)) === secondDue;
    await clearSchedulerRecord();
    await runSchedulerOk();
    const afterThird = await jobsOf(await takeJobs());
    return { first, second, afterFirst, claimed, afterSecond, secondUntouched, afterThird };
  });
  assert.equal(Number((await sql('select count(*) from scheduler_runs'))[0]), 1, 'scheduler_runs holds one row');
  assert.deepEqual(facts.afterFirst.map((job) => job.watchId), [facts.first]);
  assert.equal(facts.claimed, 't', 'the run did not record the current minute');
  assert.deepEqual(facts.afterSecond, [], 'a second run in the same minute sent a job');
  assert.ok(facts.secondUntouched, 'a second run in the same minute moved a due time');
  assert.deepEqual(facts.afterThird.map((job) => job.watchId), [facts.second], 'the run after clearing the record did not proceed');
});

test('[R2][R8] 25 due Watches are all sent in one run, the 10 oldest first; Pending, Broken and not-yet-due Watches get no job', async () => {
  await fresh();
  const ids = await insertDueSeries(25);
  const others = {
    pending: await insertWatch({ status: 'pending', due: ago('3 hours') }),
    broken: await insertWatch({ status: 'broken', due: ago('3 hours') }),
    future: await insertWatch({ due: `now() + interval '10 minutes'` }),
  };
  const before = Object.fromEntries(await Promise.all(Object.entries(others).map(async ([name, id]) => [name, await next(id)])));
  await runSchedulerOk();
  const jobs = await jobsOf(await takeJobs());
  assert.equal(jobs.length, 25, 'one run sends exactly the 25 due Active Watches');
  assert.deepEqual(new Set(jobs.map((job) => job.watchId)), new Set(ids));
  assert.deepEqual(new Set(jobs.slice(0, 10).map((job) => job.watchId)), new Set(ids.slice(0, 10)), 'the first 10 jobs are the 10 oldest');
  for (const [name, id] of Object.entries(others)) {
    assert.equal(await next(id), before[name], `the ${name} Watch was changed`);
  }
});

test('[R3] a row locked by another transaction is skipped and the rest are sent; once it is free a later run sends it', async () => {
  await fresh();
  const locked = await insertWatch({ address: 'http://fake-shop:8080/locked' });
  const free = [await insertWatch(), await insertWatch()];
  const lockedDue = await dueText(locked);
  const { finished } = await lockWatch(locked, 20, { execution: true });
  await runSchedulerOk();
  const jobs = await jobsOf(await takeJobs());
  assert.deepEqual(new Set(jobs.map((job) => job.watchId)), new Set(free), 'the free Watches were not all sent, or the locked one was');
  assert.equal(await next(locked), lockedDue, 'the locked Watch was changed');
  await finished;
  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.deepEqual((await jobsOf(await takeJobs())).map((job) => job.watchId), [locked]);
});

test('[R4] a sent Watch moves to its original due time plus 15 minutes, or to the first slot of that grid after now; a Watch not yet due is not moved', async () => {
  await fresh();
  const cases = {
    recent: await insertWatch({ due: ago('5 minutes', 654321) }),
    old: await insertWatch({ due: ago('35 minutes', 111111) }),
    veryOld: await insertWatch({ due: ago('3 hours', 999999) }),
    future: await insertWatch({ due: `now() + interval '10 minutes'` }),
  };
  const originals = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([name, id]) => [name, await next(id)])));
  await runSchedulerOk();
  assert.equal((await takeJobs()).length, 3);
  for (const name of ['recent', 'old', 'veryOld']) {
    const [row] = await sql(`select next_due_at > now() and next_due_at <= now() + interval '15 minutes',
      mod(extract(epoch from next_due_at - '${originals[name]}'::timestamptz)::numeric, 900) = 0,
      next_due_at = '${originals[name]}'::timestamptz + interval '15 minutes'
      from (${watchView(idOf(cases[name]))}) v`);
    const [inWindow, onGrid, plusOne] = row.split('|');
    assert.equal(inWindow, 't', `${name}: the next due time is not in the next 15 minutes`);
    assert.equal(onGrid, 't', `${name}: the next due time is not on the 15 minute grid of the original`);
    if (name === 'recent') assert.equal(plusOne, 't', 'recent: the next due time is not exactly 15 minutes later');
  }
  assert.equal(await next(cases.future), originals.future);
});

test('[R4] with the queue unreachable no due time moves and a whole failed batch stops the run; with it reachable again the Watches are sent', async () => {
  await fresh();
  const ids = [];
  for (let n = 0; n < 12; n += 1) ids.push(await insertWatch());
  const originals = await Promise.all(ids.map(next));
  const began = Date.now();
  await withSettings('scheduler', { SQS_ENDPOINT: 'http://127.0.0.1:9' }, (files) => runScheduler(withShop(files)));
  assert.ok(Date.now() - began < 100_000, 'the run did not stop');
  assert.deepEqual(await Promise.all(ids.map(next)), originals, 'a due time moved although nothing was sent');
  assert.deepEqual(await takeJobs(), []);
  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.equal((await takeJobs()).length, 12);
  for (const [index, id] of ids.entries()) assert.notEqual(await next(id), originals[index]);
});

test('[R5] a job is exactly {executionId, attempt}, and its execution is queued with the original due time to the microsecond', async () => {
  await fresh();
  const id = await insertWatch({ due: ago('7 minutes', 123456) });
  const original = await dueText(id);
  await runSchedulerOk();
  const bodies = await takeJobs();
  assert.equal(bodies.length, 1);
  const job = JSON.parse(bodies[0]);
  assert.deepEqual(Object.keys(job).sort(), ['attempt', 'executionId']);
  assert.equal(job.attempt, 1);
  assert.equal(await watchOfMessage(job), id);
  const sent = await executionDue(job.executionId);
  assert.ok(await sameInstant(sent, original), `the execution is due at ${sent}, not ${original}`);
  assert.equal((await sql(`select status from job_executions where id = '${job.executionId}'`))[0], 'queued');
  assert.match(original, /\.123456/, 'the test due time has microseconds');
});

// The check worker ----------------------------------------------------------------------------

// A Watch on a new fake page, Active, with the Baseline given.
async function watchOnPage(markup, baseline, options = {}) {
  const page = await setPage(html(markup));
  const id = await insertWatch({ address: page.address, baseline, ...options });
  return { id, page };
}
// The message of the Watch's planned execution, at its due time.
const jobFor = (id) => executionFor(id);
const checkRows = async (id) => (await waitFor(`a Check of ${id}`, async () => {
  const rows = await checksOf(id);
  return rows.length > 0 && rows;
}, 90_000));

// For jobs that must record nothing: sends a good job too, and waits until the queue is empty and
// the good job has been recorded, so that "nothing" cannot mean "the worker did not run".
async function assertNothingRecorded(jobs, ids) {
  const good = await watchOnPage('<span id="t">fine</span>', 'fine');
  for (const job of jobs) await sendPlainJob(job);
  await sendPlainJob(await jobFor(good.id));
  await checkRows(good.id);
  await waitForPlainQueueEmpty();
  for (const id of ids) assert.deepEqual(await checksOf(id), [], `a Check was recorded for ${id}`);
}

test('[R6] a page equal to the Baseline records one "unchanged" Check with the job\'s due time and the value, nothing else changes, and the job is deleted', async () => {
  await fresh();
  await busy();
  const { id } = await watchOnPage('<p>Price: <span id="t">  19.99 \n  EUR </span></p>', '19.99 EUR');
  // Only what this ticket protects: later tickets add fields that a Check updates.
  const protectedFields = async () =>
    (await sql(`select status, baseline, next_due_at from (${watchView(idOf(id))}) v`))[0];
  const job = await jobFor(id);
  const watchBefore = await protectedFields();
  await sendPlainJob(job);
  const [check] = await checkRows(id);
  await waitForPlainQueueEmpty();
  assert.equal((await checksOf(id)).length, 1);
  assert.equal(check.result, 'unchanged');
  assert.equal(check.value, '19.99 EUR');
  const due = await executionDue(job.executionId);
  assert.ok(await sameInstant(check.due_at, due), `due_at ${check.due_at} is not ${due}`);
  assert.equal(await protectedFields(), watchBefore, 'the status, Baseline or due time changed');
});

test('[R7] a job for a Watch that is gone, Pending or Broken records nothing and is deleted', async () => {
  await fresh();
  await busy();
  const gone = await watchOnPage('<span id="t">x</span>', 'x');
  const goneJob = await jobFor(gone.id);
  await sql(`delete from watches where ${idOf(gone.id)}`);
  const pending = await watchOnPage('<span id="t">x</span>', 'x', { status: 'pending', due: ago('3 minutes') });
  const broken = await watchOnPage('<span id="t">x</span>', 'x', { status: 'broken', due: ago('3 minutes') });
  await assertNothingRecorded(
    [goneJob, await jobFor(pending.id), await jobFor(broken.id), { executionId: randomUUID(), attempt: 1 }],
    [gone.id, pending.id, broken.id],
  );
});

test('[R9] an unreadable page records one "failed" Check, and its job is deleted', async () => {
  await fresh();
  await busy();
  const missing = await watchOnPage('<p>no such element</p>', 'x');
  const gonePage = await insertWatch({ address: 'http://fake-shop:8080/never-set', baseline: 'x' });
  for (const id of [missing.id, gonePage]) await sendPlainJob(await jobFor(id));
  await waitForPlainQueueEmpty();
  for (const id of [missing.id, gonePage]) {
    assert.deepEqual((await checksOf(id)).map((check) => check.result), ['failed']);
  }
});

test('[R10] the same job delivered twice leaves one Check', async () => {
  await fresh();
  await busy();
  const { id } = await watchOnPage('<span id="t">same</span>', 'same');
  const job = await jobFor(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await checkRows(id);
  await waitForPlainQueueEmpty();
  assert.equal((await checksOf(id)).length, 1);
  // A later job of another due time is a new Check: the Watch has no planned execution left, so this
  // is a new one, due now.
  await sendPlainJob(await jobFor(id));
  await waitFor('the second Check', async () => (await checksOf(id)).length === 2, 90_000);
  await waitForPlainQueueEmpty();
});

test('[R15] checks is unique on Watch and due time, allows unchanged, changed and failed only, and is erased with the Watch', async () => {
  await fresh();
  const id = await insertWatch();
  const due = await dueText(id);
  const later = async (minutes) => (await sql(`select to_json('${due}'::timestamptz + interval '${minutes} minutes') #>> '{}'`))[0];
  const insert = (result, at) =>
    trySql(`insert into checks (watch_id, due_at, result, value) values ('${id}', '${at}', '${result}', 'x')`);
  assert.equal((await insert('unchanged', due)).code, 0);
  assert.notEqual((await insert('unchanged', due)).code, 0, 'a second Check with the same due time was accepted');
  assert.equal((await insert('changed', await later(1))).code, 0);
  assert.equal((await insert('failed', await later(2))).code, 0);
  assert.notEqual((await insert('bogus', await later(3))).code, 0, 'a bogus result was accepted');
  assert.equal((await checksOf(id)).length, 3);
  await sql(`delete from watches where ${idOf(id)}`);
  assert.equal((await checksOf(id)).length, 0, 'the Checks outlived the Watch');
});

// Startup ---------------------------------------------------------------------------------------

const BAD_SETTINGS = [['missing', null], ['not an address', 'not a queue address']];

for (const [name, value] of BAD_SETTINGS) {
  test(`[R12] a run of the scheduler fails and names PLAIN_CHECK_QUEUE_URL when it is ${name}, and moves nothing`, async () => {
    await fresh();
    await busy();
    const { id } = await watchOnPage('<span id="t">kept</span>', 'kept');
    const original = await next(id);
    const result = await withSettings('scheduler', { PLAIN_CHECK_QUEUE_URL: value }, (files) => runScheduler(withShop(files)));
    assert.notEqual(result.code, 0, 'the run succeeded');
    assert.ok(result.output.includes('PLAIN_CHECK_QUEUE_URL'), result.output.slice(-1500));
    assert.equal(await next(id), original);
    assert.deepEqual(await checksOf(id), []);
    // With the setting right, the same Watch is Checked.
    await runSchedulerOk();
    assert.equal((await checkRows(id)).length, 1);
  });

  test(`[R12] the scheduler service refuses to start when PLAIN_CHECK_QUEUE_URL is ${name}`, async () => {
    await quiet();
    try {
      await withServiceSettings('scheduler', { PLAIN_CHECK_QUEUE_URL: value }, async () => {
        await waitFor('the scheduler to name the setting', async () => (await logs('scheduler')).includes('PLAIN_CHECK_QUEUE_URL'), 60_000);
        await waitFor('the scheduler to exit with an error', async () => {
          const state = (await inspect('scheduler')).State;
          return state.Status === 'exited' && state.ExitCode !== 0;
        }, 30_000);
      });
    } finally {
      await composeOk(['stop', 'scheduler'], { files: withShop() });
    }
  });

  test(`[R12] the check worker refuses to start when PLAIN_CHECK_QUEUE_URL is ${name}, and takes no job; with the setting back it handles the job`, async () => {
    await fresh();
    const { id } = await watchOnPage('<span id="t">kept</span>', 'kept');
    try {
      await withServiceSettings('check-worker', { PLAIN_CHECK_QUEUE_URL: value }, async () => {
        await waitFor('the check worker to name the setting', async () => (await logs('check-worker')).includes('PLAIN_CHECK_QUEUE_URL'), 60_000);
        await waitFor('the check worker to exit with an error', async () => {
          const state = (await inspect('check-worker')).State;
          return state.Status === 'exited' && state.ExitCode !== 0;
        }, 30_000);
        await sendPlainJob(await jobFor(id));
        await sleep(5000);
        assert.deepEqual(await checksOf(id), [], 'a job was handled');
      });
    } finally {
      await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'check-worker'], { files: withShop() });
      busyStack = Promise.resolve();
    }
    assert.equal((await checkRows(id)).length, 1);
    await waitForPlainQueueEmpty();
  });
}

test('[R13] the plain-check queue exists the moment LocalStack is healthy again after a restart, and a run still gets its Check', async () => {
  await fresh();
  await busy();
  await composeOk(['restart', 'localstack'], { files: withShop() });
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  assert.match(await plainQueueUrl(), /plain-check$/);
  assert.equal((await plainQueueAttributes()).VisibilityTimeout, '120');
  const { id } = await watchOnPage('<span id="t">after</span>', 'after');
  await runSchedulerOk();
  assert.equal((await checkRows(id)).length, 1);
  await waitForPlainQueueEmpty();
});

// Keep last: it runs the real scheduler service, which wakes at the start of each minute.
test('[R11] the real scheduler service sends a due Watch within about 70 seconds and the check worker records its Check', async () => {
  await fresh();
  await busy();
  const { id } = await watchOnPage('<span id="t">timer</span>', 'timer', { due: ago('1 minute', 5) });
  const original = await dueText(id);
  await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'scheduler'], { files: withShop() });
  try {
    const began = Date.now();
    await waitFor('the scheduler to Check the Watch', async () => (await checksOf(id)).length > 0, 80_000);
    assert.ok(Date.now() - began < 80_000);
    const [check] = await checksOf(id);
    assert.equal(check.result, 'unchanged');
    assert.ok(await sameInstant(check.due_at, original));
    assert.notEqual(await next(id), original, 'the next due time did not move');
    assert.equal((await inspect('scheduler')).State.Status, 'running');
  } finally {
    await composeOk(['stop', 'scheduler'], { files: withShop() });
  }
});

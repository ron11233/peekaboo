// Checks run as jobs of a job scheduler. A Watch's checks are a job (table jobs: its task, params,
// interval and queue), and each run of a job is an execution (table job_executions: due time, status,
// attempt, worker). The scheduler sends each execution due within its look-ahead to the job's queue,
// delayed until its due time, and plans the next one of a recurring job. A worker runs the execution
// and records how it ended.
//
// R1  a run sends an execution due within SCHEDULER_LOOKAHEAD_SECONDS (300 by default) delayed until
//     its due time, marks it queued and plans the next one 15 minutes later; one due later is not sent
// R2  with SCHEDULER_LOOKAHEAD_SECONDS 0 only executions already due are sent
// R3  the scheduler refuses to start with a SCHEDULER_LOOKAHEAD_SECONDS that is not a whole number of
//     seconds from 0 to 840, names the setting and sends nothing
// R4  a Check that succeeds marks its execution succeeded, with its worker and times, and notes the
//     due time on the job as its last run
// R5  a Check that fails moves its execution to retrying with attempt 2 at the first retry delay,
//     with the reason, and removes the planned next execution
// R6  a first Check is a one-off job: its execution succeeds and the job is done
// R7  the migration turns each Watch's schedule into a job with its executions, and rolling back
//     brings the columns of the Watch back
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { cleanup, composeOk, sleep, sql, waitFor, withSettings } from './helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, closeQueueClient, html, sendJob, setPage, startFirstCheckStack, watchRow, withShop,
} from './first-check-helpers.mjs';
import {
  clearSchedulerRecord, closeSchedulerQueueClient, executionsOf, insertWatch, plainQueueCounts, resetState,
  runScheduler, runSchedulerOk, takeJobs, theUser, waitForPlainQueueEmpty, watchOfMessage,
} from './scheduler-helpers.mjs';

const SETTING = 'SCHEDULER_LOOKAHEAD_SECONDS';

let stack;
const started = () => (stack ??= startFirstCheckStack());

// The scheduler and the check worker stopped, so that the tests alone decide when jobs are sent and read.
let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await started();
    await composeOk(['stop', 'scheduler', 'check-worker'], { files: withShop() });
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

async function fresh() {
  await quiet();
  await resetState();
  if (!busyStack) await takeJobs();
}

const withScheduler = (settings, body) =>
  withSettings('scheduler', settings, (files) => body([...withShop(), files[1]]));

const text = async (query) => (await sql(query))[0];

// Waits until the Watch's first execution is no longer queued or running.
const waitForFirstEnded = (id) =>
  waitFor('the execution to end', async () => !['queued', 'running'].includes((await executionsOf(id))[0]?.status), 60_000);
const secondsBetween = (later, earlier) => (Date.parse(later) - Date.parse(earlier)) / 1000;

// The look-ahead -----------------------------------------------------------------------------------

for (const value of ['soon', '841', '-1', '1.5']) {
  test(`[R3] the scheduler refuses ${SETTING}=${value}, names the setting and sends nothing`, async () => {
    await fresh();
    const id = await insertWatch();
    const result = await withScheduler({ [SETTING]: value }, (files) => runScheduler(files));
    assert.notEqual(result.code, 0, 'the run succeeded');
    assert.ok(result.output.includes(SETTING), result.output.slice(-1500));
    assert.deepEqual((await executionsOf(id)).map((e) => e.status), ['pending']);
    assert.deepEqual(await takeJobs(), []);
  });
}

test('[R1] a run sends an execution due in 45 s at once, delayed until then, and plans the next; one due in 6 minutes stays', async () => {
  await fresh();
  const near = await insertWatch({ due: `date_trunc('second', now()) + interval '45 seconds'` });
  const far = await insertWatch({ due: `now() + interval '6 minutes'` });
  const [farBefore] = await executionsOf(far);
  await runSchedulerOk();

  const counts = await plainQueueCounts();
  assert.deepEqual([counts.waiting, counts.delayed], [0, 1], `the job is not delayed: ${JSON.stringify(counts)}`);
  const [sent, planned] = await executionsOf(near);
  assert.deepEqual([sent.status, sent.attempt], ['queued', 1]);
  assert.ok(sent.queued_at, 'the execution has no time it was sent');
  assert.equal(planned.status, 'pending');
  assert.equal(secondsBetween(planned.scheduled_at, sent.scheduled_at), 15 * 60, 'the next is not 15 minutes later');
  assert.deepEqual(await executionsOf(far), [farBefore], 'the execution due in 6 minutes changed');

  // It becomes visible at its due time, not before.
  let jobs = [];
  await waitFor('the delayed job', async () => {
    jobs = jobs.concat((await takeJobs()).map((body) => JSON.parse(body)));
    return jobs.length > 0;
  }, 90_000);
  const early = Number(await text(`select extract(epoch from scheduled_at - now()) from job_executions
    where id = '${sent.id}'`));
  assert.ok(early < 2, `the job came ${early} s before its due time`);
  assert.deepEqual(jobs, [{ executionId: sent.id, attempt: 1 }]);
  assert.equal(await watchOfMessage(jobs[0]), near);
});

test('[R2] with the look-ahead at 0 only an execution already due is sent', async () => {
  await fresh();
  const due = await insertWatch();
  const soon = await insertWatch({ due: `now() + interval '2 minutes'` });
  await withScheduler({ [SETTING]: '0' }, async (files) => {
    const result = await runScheduler(files);
    assert.equal(result.code, 0, result.output.slice(-3000));
  });
  assert.deepEqual((await executionsOf(due)).map((e) => e.status), ['queued', 'pending']);
  assert.deepEqual((await executionsOf(soon)).map((e) => e.status), ['pending']);
  const jobs = (await takeJobs()).map((body) => JSON.parse(body));
  assert.deepEqual(await Promise.all(jobs.map(watchOfMessage)), [due]);
  await clearSchedulerRecord();
});

// How an execution ends -----------------------------------------------------------------------------

test('[R4] a Check that succeeds marks its execution succeeded with its worker and times, and the job notes its last run', async () => {
  await fresh();
  await busy();
  const page = await setPage(html('<span id="t">old</span>'));
  const id = await insertWatch({ address: page.address, baseline: 'old' });
  await runSchedulerOk();
  await waitForFirstEnded(id);
  await waitForPlainQueueEmpty(60_000);
  const [done, planned] = await executionsOf(id);
  assert.deepEqual([done.status, done.attempt, done.error], ['succeeded', 1, null]);
  assert.match(done.worker_id, /^.+:\d+$/, 'no worker is noted');
  const [queued, startedAt, finished] = [done.queued_at, done.started_at, done.finished_at].map(Date.parse);
  assert.ok(queued <= startedAt && startedAt <= finished, 'the times are out of order');
  assert.equal(planned.status, 'pending');
  const lastRun = await text(`select to_json(last_run_at) #>> '{}' from jobs where id = '${done.job_id}'`);
  assert.equal(Date.parse(lastRun), Date.parse(done.scheduled_at));
});

test('[R5] a Check that fails moves its execution to retrying, attempt 2, at the first retry delay, and drops the planned next one', async () => {
  await fresh();
  await busy();
  const page = await setPage(html('<span id="t">old</span>'), { status: 404 });
  const id = await insertWatch({ address: page.address, baseline: 'old' });
  await runSchedulerOk();
  await waitForFirstEnded(id);
  await waitForPlainQueueEmpty(60_000);
  const executions = await executionsOf(id);
  assert.equal(executions.length, 1, `the planned next execution is still there: ${JSON.stringify(executions)}`);
  const [retrying] = executions;
  assert.deepEqual([retrying.status, retrying.attempt, retrying.error], ['retrying', 2, 'page_gone']);
  // The first of CHECK_RETRY_DELAYS_SECONDS, 900 by default.
  const left = Number(await text(`select extract(epoch from scheduled_at - now()) from job_executions
    where id = '${retrying.id}'`));
  assert.ok(left > 840 && left <= 900, `retried in ${left} s, not in 900 s`);
  assert.equal((await watchRow(id)).status, 'active');
});

test('[R6] a first Check is a one-off job: its execution succeeds and the job is done', async () => {
  await started();
  await resetState();
  const page = await setPage(html('<span id="t">19.99</span>'));
  const id = await insertWatch({ status: 'pending', address: page.address, baseline: null, observed: null, due: null });
  const { executionId } = await sendJob(id);
  await waitFor('the first Check', async () => (await watchRow(id)).observed_value !== null, 60_000);
  await waitFor('the execution to finish', async () =>
    (await text(`select status from job_executions where id = '${executionId}'`)) === 'succeeded', 30_000);
  const job = JSON.parse(await text(`select row_to_json(j) from jobs j
    join job_executions e on e.job_id = j.id where e.id = '${executionId}'`));
  assert.deepEqual([job.task_id, job.queue, job.interval_minutes, job.status, job.params],
    ['first-check', 'first-check', null, 'done', { watchId: id }]);
});

// The migration ------------------------------------------------------------------------------------

// Reverts migrations: kept last.
test('[R7] the migration turns each Watch\'s schedule into a job with its executions, and rolling back brings the columns back', async () => {
  await quiet();
  await resetState();
  const typeorm = (command) => composeOk(['run', '--rm', '--no-deps', 'migrate', 'npx', 'typeorm', command, '-d',
    'dist/database/data-source.js'], { files: withShop() });
  const hasJobs = async () => (await text(`select to_regclass('public.jobs') is not null`)) === 't';
  const backBeforeJobs = async () => {
    for (let n = 0; n < 10 && (await hasJobs()); n += 1) await typeorm('migration:revert');
    assert.ok(!(await hasJobs()), 'reverting the migrations did not remove the jobs table');
  };
  const user = await theUser();
  const insert = (values) => text(`with i as (insert into watches (user_id, page_address, website, selector,
      alternative_selectors, status, observed_value, baseline, confirmed_at, reading_method, next_due_at,
      failure_count, last_used_due_at)
    values ('${user}', ${values}) returning id) select id from i`);
  const ids = {};
  try {
    await backBeforeJobs();
    ids.active = await insert(`'http://a.test/x', 'a.test', '#t', '{}', 'active', 'v', 'v', now(), 'browser',
      timestamptz '2030-01-01 10:03:00.123456+00', 2, timestamptz '2030-01-01 09:48:00+00'`);
    ids.noWebsite = await insert(`'http://b.test/x', null, '#t', '{}', 'active', 'v', 'v', now(), null,
      timestamptz '2030-01-01 10:00:00+00', 0, null`);
    ids.broken = await insert(`'http://c.test/', 'c.test', '#t', '{}', 'broken', 'v', 'v', now(), 'plain', null, 5, null`);
    ids.pending = await insert(`'http://d.test/', 'd.test', '#t', '{}', 'pending', null, null, null, null, null, 0, null`);
  } finally {
    await typeorm('migration:run');
  }

  const jobOf = async (id) => JSON.parse(await text(`select row_to_json(j) from jobs j
    where j.params @> jsonb_build_object('watchId', '${id}'::text)`) ?? 'null');
  const executionsOfJob = async (job) => (await sql(`select row_to_json(e) from job_executions e
    where job_id = '${job.id}' order by scheduled_at`)).map((row) => JSON.parse(row));
  const shape = (job) => [job.task_id, job.queue, job.rate_limit_key, job.interval_minutes, job.status];

  const active = await jobOf(ids.active);
  assert.deepEqual(shape(active), ['page-check', 'browser-check', 'a.test', 15, 'active']);
  assert.equal(Date.parse(active.last_run_at), Date.parse('2030-01-01T09:48:00Z'));
  const [retrying, ...more] = await executionsOfJob(active);
  assert.deepEqual(more, []);
  assert.deepEqual([retrying.status, retrying.attempt], ['retrying', 3], 'the 2 Failures in a row are not kept');
  assert.equal(await text(`select to_json(scheduled_at) #>> '{}' from job_executions where id = '${retrying.id}'`),
    '2030-01-01T10:03:00.123456+00:00');

  const noWebsite = await jobOf(ids.noWebsite);
  assert.deepEqual(shape(noWebsite), ['page-check', 'plain-check', 'http://b.test/x', 15, 'active']);
  assert.deepEqual((await executionsOfJob(noWebsite)).map((e) => [e.status, e.attempt]), [['pending', 1]]);

  const broken = await jobOf(ids.broken);
  assert.deepEqual(shape(broken), ['page-check', 'plain-check', 'c.test', 15, 'failed']);
  assert.deepEqual(await executionsOfJob(broken), []);

  const pending = await jobOf(ids.pending);
  assert.deepEqual(shape(pending), ['first-check', 'first-check', null, null, 'active']);
  assert.deepEqual((await executionsOfJob(pending)).map((e) => e.status), ['pending']);

  const columns = `to_json(next_due_at) #>> '{}', failure_count, to_json(last_used_due_at) #>> '{}'`;
  try {
    await backBeforeJobs();
    const row = async (id) => (await sql(`select concat_ws('|', ${columns}) from watches where id = '${id}'`))[0];
    assert.equal(await row(ids.active), '2030-01-01T10:03:00.123456+00:00|2|2030-01-01T09:48:00+00:00');
    assert.equal(await row(ids.noWebsite), '2030-01-01T10:00:00+00:00|0');
    assert.equal(await row(ids.broken), '5');
    assert.equal(await row(ids.pending), '0');
  } finally {
    await typeorm('migration:run');
  }
  assert.ok(await hasJobs(), 'running the migrations again did not add the jobs table');
  await resetState();
});

// Shared helpers for the tests of Failures and Broken Watches (ticket #17). The stack is the one of
// the scheduler tests with the scheduler and the check worker stopped: tests start their own check
// worker and send plain-check jobs themselves.
//
// What the tests expect, besides what earlier tickets built:
//   failure count           how many Failures in a row, from the attempt of the page-check job's
//                           latest execution (failuresOfJob in first-check-helpers.mjs)
//   watches.failure_reason  of an Active Watch: null; of a Broken one: the reason of the 5th Failure
//   alerts                  type 'broken' with a null change_id, at most one per Watch
import assert from 'node:assert/strict';
import { purgePlainQueue, quietStack } from './alert-helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, failuresOfJob, html, setPage, shopRequests, watchRow, withShop,
} from './first-check-helpers.mjs';
import { composeOk, sleep, sql, waitFor, withSettings } from './helpers.mjs';
import {
  checksOf, executionFor, idOf, insertWatch, jobIdOf, nextStepOf, plannedOf, resetState, sendPlainJob, setDue,
  waitForPlainQueueEmpty,
} from './scheduler-helpers.mjs';

export const RETRIES = 'CHECK_RETRY_DELAYS_SECONDS';
export const SECOND_LOOK_SECONDS = 3;
// The default waits after the 1st to 4th Failure: 15 min, 1 h, 4 h and 12 h.
export const DEFAULT_WAITS = [900, 3600, 14_400, 43_200];
export const REASONS = ['page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long'];

// Settings from the developer's shell must not change what the tests see.
for (const name of [RETRIES, 'SECOND_LOOK_DELAY_SECONDS']) delete process.env[name];

// The check worker ------------------------------------------------------------------------------

// The settings of the proved worker as text, or undefined when there is none.
let running;
// Whether a worker may be polling the queue.
let alive = false;

export async function stopCheckWorker() {
  running = undefined;
  if (!alive) return;
  await composeOk(['stop', 'check-worker'], { files: withShop() });
  // A long poll that the stopped worker left open would still take the next job.
  await sleep(PLAIN_POLL_LEFTOVER);
  alive = false;
}

// For a worker that has exited by itself: it has left no poll behind.
export const workerRefused = () => (alive = false);

// Recreates the check worker with these settings. Does not wait for it.
export async function createCheckWorker(settings = {}) {
  running = undefined;
  alive = true;
  await withSettings('check-worker', { SECOND_LOOK_DELAY_SECONDS: String(SECOND_LOOK_SECONDS), ...settings }, (files) =>
    composeOk(['up', '-d', '--no-deps', '--force-recreate', 'check-worker'], { files: withShop(files) }));
}

// No Watches, no jobs, and a check worker with these settings that has proved to take jobs. With no
// settings, CHECK_RETRY_DELAYS_SECONDS is what compose.yaml gives it.
export async function freshWorker(settings = {}) {
  await quietStack();
  const wanted = JSON.stringify(settings);
  if (running !== wanted) await stopCheckWorker();
  await resetState();
  await purgePlainQueue();
  if (running === wanted) return;
  await createCheckWorker(settings);
  const warm = await watchShowing('warm', 'warm');
  await sendPlainJob(await freshJob(warm.id));
  await waitFor('the check worker to record a Check', async () => (await checksOf(warm.id)).length === 1, 90_000);
  await sql(`delete from watches where ${idOf(warm.id)}`);
  await waitForPlainQueueEmpty();
  running = wanted;
}

// Pages -------------------------------------------------------------------------------------------

const element = (value) => html(`<span id="t">${value}</span>`);
const TOO_LONG = 'x'.repeat(2001);

// A page that gives each Failure reason. The status pages have the element, so that the reason can
// only come from the status.
const BROKEN_PAGES = {
  page_gone: [element('there'), { status: 404 }],
  blocked: [element('there'), { status: 403 }],
  unreachable: [element('there'), { status: 500 }],
  element_not_found: [html('<p>no such element</p>'), {}],
  value_too_long: [element(TOO_LONG), {}],
};

export const showValue = (page, value) => setPage(element(value), { path: page.path });
export const breakPage = (page, reason) => {
  const [markup, options] = BROKEN_PAGES[reason];
  return setPage(markup, { ...options, path: page.path });
};
export const requestCount = async (page) => (await shopRequests(page.path)).length;
export const waitForRead = (page, count = 1) =>
  waitFor(`${page.path} to be read ${count} time(s)`, async () => (await requestCount(page)) >= count, 30_000);

// Watches and jobs --------------------------------------------------------------------------------

// An Active Watch on a new fake page that shows `value`, with the Baseline given.
export async function watchShowing(value, baseline, options = {}) {
  const page = await setPage(element(value));
  const id = await insertWatch({ address: page.address, baseline, ...options });
  return { id, page };
}

// An Active Watch whose page gives this Failure reason.
export async function brokenPageWatch(reason = 'element_not_found', options = {}) {
  const watch = await watchShowing('old', 'old', options);
  await breakPage(watch.page, reason);
  return watch;
}

// A time as the database writes it, with microseconds.
export const timeText = async (expression) => (await sql(`select to_json(${expression}) #>> '{}'`))[0];

// The message of an execution that is newer than every one made before it, and not late: the
// Watch's planned execution (a retry, for example), due now.
export const freshJob = (id) => executionFor(id, 'clock_timestamp()');
export const secondOf = nextStepOf;

// Sends the job and waits until nothing is left on the queue, a second look included.
export async function deliver(job) {
  await sendPlainJob(job);
  await waitForPlainQueueEmpty(45_000);
}

// Results -------------------------------------------------------------------------------------------

// Makes the Watch's planned execution the retry after `count` Failures in a row.
// Sets the Failures in a row on the Watch's planned execution, planning one due now if it has none.
export async function setFailureCount(id, count) {
  const [planned] = await sql(`select ${plannedOf(id)}`);
  if (!planned) await setDue(id, 'clock_timestamp()');
  await sql(`update job_executions set attempt = ${count + 1}, status = '${count > 0 ? 'retrying' : 'pending'}'
    where id = ${plannedOf(id)}`);
}
// The Failures in a row (see failuresOfJob).
export const failureCount = async (id) => Number((await sql(`select ${failuresOfJob(jobIdOf(id))}`))[0]);
export const reasonsOf = async (id) => (await checksOf(id)).map((check) => [check.result, check.failure_reason]);
export const changesOf = async (id) =>
  (await sql(`select row_to_json(c) from changes c where watch_id = '${id}' order by created_at`))
    .map((row) => JSON.parse(row));

// The columns of a Watch that a Check must not touch unless it says so.
export async function valuesOf(id) {
  const { status, baseline, observed_value, failure_reason } = await watchRow(id);
  const [next_due_at = null] = await sql(`select to_json(scheduled_at) #>> '{}' from job_executions where id = ${plannedOf(id)}`);
  return { status, baseline, observed_value, failure_reason, next_due_at };
}

// How many seconds from now, by the database's clock, the Watch is due.
export async function secondsUntilNextDue(id) {
  const [seconds] = await sql(
    `select extract(epoch from scheduled_at - clock_timestamp()) from job_executions where id = ${plannedOf(id)}`);
  assert.ok(seconds, 'the Watch has no next due time');
  return Number(seconds);
}

export async function assertDueIn(id, wait, message) {
  const left = await secondsUntilNextDue(id);
  assert.ok(left > wait - 45 && left <= wait + 1, `${message}: due in ${left} s, not in ${wait} s`);
}

// Gives the Watch a next due time that no retry wait matches, so that a test can see it replaced.
export const farDue = (id) =>
  sql(`update job_executions set scheduled_at = now() + interval '3 days' where id = ${plannedOf(id)}`);

// One Failure of the Watch, whose page must already give `reason`: one more "failed" Check.
export async function fail(id, reason = 'element_not_found') {
  const before = (await checksOf(id)).length;
  const job = await freshJob(id);
  await deliver(job);
  const checks = await checksOf(id);
  assert.equal(checks.length, before + 1, `the Failure recorded no Check: ${JSON.stringify(checks)}`);
  assert.deepEqual([checks.at(-1).result, checks.at(-1).failure_reason], ['failed', reason]);
  return job;
}

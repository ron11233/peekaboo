// The scheduler sends each Watch to the queue of its reading method (ticket #20). The scheduler and
// both check workers are stopped, so that the jobs stay on the queues and can be read.
//
// R1  a due browser Watch gets a job on browser-check, a plain one on plain-check
// R2  browser-check: back after 2 minutes, 4 deliveries, then browser-check-dead, kept 14 days; both
//     exist again after LocalStack restarts
// R3  the scheduler refuses to start without a valid BROWSER_CHECK_QUEUE_URL
// R16 an Active Watch with no saved method counts as plain, and no Watch's method is changed
// R18 a Broken Watch gets no job and stays Broken
// R19 a queue to which every send of a batch fails is left out for the rest of the run, and the
//     other keeps being filled
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  BROWSER, BROWSER_WORKER, PLAIN, closeBrowserCheckClient, insertMethodWatch, purge, quietScheduler, stackFiles,
  stopServices, takeFrom,
} from './browser-check-helpers.mjs';
import { requestCount, setAnswers } from './browser-helpers.mjs';
import { attributesOf, closeDeadLetterClient } from './dead-letter-helpers.mjs';
import { closeQueueClient, watchRow } from './first-check-helpers.mjs';
import { cleanup, composeOk, waitFor, withSettings } from './helpers.mjs';
import {
  ago, clearSchedulerRecord, closeSchedulerQueueClient, dueText, executionDue, resetState, runScheduler,
  plannedIdOf, runSchedulerOk, watchOfMessage,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closeDeadLetterClient();
  closeBrowserCheckClient();
  await cleanup();
});

let silent;
const quiet = () =>
  (silent ??= (async () => {
    await quietScheduler();
    await stopServices('check-worker', BROWSER_WORKER);
  })());

async function fresh() {
  await quiet();
  await resetState();
  await purge(PLAIN);
  await purge(BROWSER);
}

// The Watches of the jobs on the queue, taking them off it.
const idsOn = async (queue) => (await Promise.all((await takeFrom(queue)).map(watchOfMessage))).sort();

// `count` due Watches of one method, from `oldest` minutes ago on, a second apart.
// Due times off the 15 minute grid of now, so that the next execution of a sent Watch is planned
// beyond the scheduler's look-ahead and is not sent in the same run.
async function dueWatches(method, count, oldest) {
  const ids = [];
  for (let n = 0; n < count; n += 1) {
    ids.push(await insertMethodWatch(method, { due: ago(`${oldest * 60 - n} seconds`, 123456) }));
  }
  return ids;
}

const duesOf = (ids) => Promise.all(ids.map(dueText));

async function assertSentAndMoved(queue, ids, before, what) {
  assert.deepEqual(await idsOn(queue), [...ids].sort(), `${what}: not every job is on ${queue}`);
  for (const [index, due] of (await duesOf(ids)).entries()) {
    assert.notEqual(due, before[index], `${what}: a sent Watch kept its due time`);
  }
}

// One run with other settings of the scheduler. Returns its output.
const runWith = (settings) =>
  withSettings('scheduler', settings, async (files) => {
    const result = await runScheduler(stackFiles(files));
    assert.equal(result.code, 0, `the run failed:\n${result.output.slice(-3000)}`);
    return result.output;
  });

const MISSING = (name) => `http://localstack:4566/000000000000/no-such-${name}`;
const BROKEN_BROWSER = { BROWSER_CHECK_QUEUE_URL: MISSING(BROWSER) };
const BROKEN_PLAIN = { PLAIN_CHECK_QUEUE_URL: MISSING(PLAIN) };

test('[R2] browser-check gives a job back after 2 minutes, 4 times in all, then moves it to browser-check-dead, which keeps it 14 days', async () => {
  await quiet();
  const queue = await attributesOf(BROWSER);
  assert.equal(queue.VisibilityTimeout, '120');
  const dead = await attributesOf(`${BROWSER}-dead`);
  const policy = JSON.parse(queue.RedrivePolicy);
  assert.equal(Number(policy.maxReceiveCount), 4);
  assert.equal(policy.deadLetterTargetArn, dead.QueueArn);
  assert.equal(dead.MessageRetentionPeriod, '1209600');
});

test('[R1][R16] a due browser Watch gets its job on browser-check; a plain one, and one with no method, on plain-check', async () => {
  await fresh();
  const browser = await insertMethodWatch('browser');
  const plain = await insertMethodWatch('plain');
  const none = await insertMethodWatch(null);
  const browserDue = await dueText(browser);
  await runSchedulerOk();
  const browserJobs = await takeFrom(BROWSER);
  assert.equal(browserJobs.length, 1);
  assert.deepEqual(Object.keys(browserJobs[0]).sort(), ['attempt', 'executionId']);
  assert.equal(await watchOfMessage(browserJobs[0]), browser);
  assert.equal(await executionDue(browserJobs[0].executionId), browserDue);
  assert.deepEqual(await idsOn(PLAIN), [plain, none].sort());
  const methods = [];
  for (const id of [browser, plain, none]) methods.push((await watchRow(id)).reading_method);
  assert.deepEqual(methods, ['browser', 'plain', null], 'the run changed a reading method');
});

test('[R18] a Broken or Pending browser Watch gets no job and stays as it is, while an Active one gets a job', async () => {
  await fresh();
  const active = await insertMethodWatch('browser');
  const broken = await insertMethodWatch('browser', { status: 'broken', due: ago('3 hours') });
  const pending = await insertMethodWatch('browser', { status: 'pending', due: ago('3 hours') });
  const before = [await watchRow(broken), await watchRow(pending)];
  await runSchedulerOk();
  assert.deepEqual(await idsOn(BROWSER), [active]);
  assert.deepEqual(await idsOn(PLAIN), []);
  assert.deepEqual([await watchRow(broken), await watchRow(pending)], before);
});

for (const [name, value] of [['missing', null], ['not a web address', 'not-an-address'], ['not http', 'ftp://queue/x']]) {
  test(`[R3] the scheduler refuses to start when BROWSER_CHECK_QUEUE_URL is ${name}, and sends nothing`, async () => {
    await fresh();
    const id = await insertMethodWatch('plain');
    const due = await dueText(id);
    await withSettings('scheduler', { BROWSER_CHECK_QUEUE_URL: value }, async (files) => {
      const result = await runScheduler(stackFiles(files));
      assert.notEqual(result.code, 0, 'the scheduler ran');
      assert.match(result.output, /BROWSER_CHECK_QUEUE_URL/, 'the error does not name the setting');
    });
    assert.equal(await dueText(id), due);
    assert.deepEqual(await idsOn(PLAIN), []);
  });
}

test('[R19] with browser-check unreachable, plain Watches are still sent, later browser Watches are left out, and the next run sends them', async () => {
  await fresh();
  // The first batch of 10 is: 1 browser Watch and the 9 oldest plain ones. It is the only browser
  // send of that batch, which is enough to count the queue as broken.
  const [first] = await dueWatches('browser', 1, 52);
  const plain = await dueWatches('plain', 12, 47);
  const later = await dueWatches('browser', 3, 37);
  const newestPlain = await dueWatches(null, 2, 22);
  const browser = [first, ...later];
  const browserBefore = await duesOf(browser);
  const plainBefore = await duesOf([...plain, ...newestPlain]);
  // The log names executions.
  const [firstExecution, ...laterExecutions] = await Promise.all(browser.map(plannedIdOf));
  const output = await runWith(BROKEN_BROWSER);
  await assertSentAndMoved(PLAIN, [...plain, ...newestPlain], plainBefore, 'browser-check broken');
  assert.deepEqual(await duesOf(browser), browserBefore, 'a due time moved although nothing was sent');
  assert.ok(output.includes(firstExecution), 'the failed send is not in the log');
  for (const id of laterExecutions) assert.ok(!output.includes(id), 'a later batch tried the broken queue again');
  await clearSchedulerRecord();
  await runSchedulerOk();
  await assertSentAndMoved(BROWSER, browser, browserBefore, 'the next run');
});

test('[R19] with plain-check unreachable, browser Watches are still sent, also those after more than a batch of plain ones', async () => {
  await fresh();
  const plain = await dueWatches('plain', 15, 52);
  const browser = await dueWatches('browser', 12, 37);
  const plainBefore = await duesOf(plain);
  const browserBefore = await duesOf(browser);
  const plainExecutions = await Promise.all(plain.map(plannedIdOf));
  const output = await runWith(BROKEN_PLAIN);
  await assertSentAndMoved(BROWSER, browser, browserBefore, 'plain-check broken');
  assert.deepEqual(await duesOf(plain), plainBefore, 'a due time moved although nothing was sent');
  assert.deepEqual(await idsOn(PLAIN), []);
  const tried = plainExecutions.filter((id) => output.includes(id));
  assert.equal(tried.length, 10, 'not exactly the first batch tried the broken queue');
});

test('[R19] a browser-check queue that never answers does not stop the plain Watches from being sent', async () => {
  await fresh();
  const hanging = await setAnswers([{ hang: true }]);
  // Eight sends of 5 seconds each: longer than the database lets a transaction be idle (30 s).
  const browser = await dueWatches('browser', 8, 52);
  const plain = await dueWatches('plain', 2, 37);
  const browserBefore = await duesOf(browser);
  const plainBefore = await duesOf(plain);
  // With no endpoint, each queue is reached at its own address.
  await runWith({ SQS_ENDPOINT: null, BROWSER_CHECK_QUEUE_URL: hanging.address });
  await assertSentAndMoved(PLAIN, plain, plainBefore, 'browser-check hanging');
  assert.deepEqual(await duesOf(browser), browserBefore);
});

// The queue client posts to the root of the queue's host, not to the path of the queue URL, so only a
// root that hangs makes each send run into its time limit.
test('[R19] sends that each run into the 5 s limit, for longer than the database lets a transaction be idle, do not lose the plain Watches', async () => {
  await fresh();
  const hanging = await setAnswers([{ hang: true }], '');
  const browser = await dueWatches('browser', 8, 52);
  const plain = await dueWatches('plain', 2, 37);
  const browserBefore = await duesOf(browser);
  const plainBefore = await duesOf(plain);
  const began = Date.now();
  await runWith({ SQS_ENDPOINT: null, BROWSER_CHECK_QUEUE_URL: hanging.address });
  assert.ok(Date.now() - began >= 40_000, 'the sends did not hang');
  assert.ok((await requestCount('')) >= 8, 'the sends did not reach the hanging queue');
  await assertSentAndMoved(PLAIN, plain, plainBefore, 'browser-check hanging');
  assert.deepEqual(await duesOf(browser), browserBefore);
});

test('[R19] a whole batch of hanging browser sends does not lose the plain Watches that are due after that batch', async () => {
  await fresh();
  const hanging = await setAnswers([{ hang: true }], '');
  // The first batch holds browser Watches only, and its 10 sends take about 50 s.
  const browser = await dueWatches('browser', 10, 52);
  const plain = await dueWatches('plain', 2, 37);
  const browserBefore = await duesOf(browser);
  const plainBefore = await duesOf(plain);
  await runWith({ SQS_ENDPOINT: null, BROWSER_CHECK_QUEUE_URL: hanging.address });
  await assertSentAndMoved(PLAIN, plain, plainBefore, 'browser-check hanging');
  assert.deepEqual(await duesOf(browser), browserBefore);
});

// Kept last: LocalStack loses every queue.
test('[R2] browser-check and browser-check-dead exist again after LocalStack restarts', async () => {
  await quiet();
  await composeOk(['restart', 'localstack'], { files: stackFiles() });
  await waitFor('the queues to be back', async () => {
    try {
      return JSON.parse((await attributesOf(BROWSER)).RedrivePolicy).maxReceiveCount !== undefined
        && (await attributesOf(`${BROWSER}-dead`)).MessageRetentionPeriod === '1209600';
    } catch {
      return false;
    }
  }, 90_000);
});

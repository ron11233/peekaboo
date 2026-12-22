// Our own errors on scheduled browser Checks, the restart of the browser after a number of reads, and
// the settings of the browser-check worker (ticket #20).
//
// R3  the browser-check worker refuses to start without a valid BROWSER_CHECK_QUEUE_URL
// R9  after BROWSER_RESTART_AFTER_PAGES reads, failed ones too, the browser closes between reads and
//     the next read starts a new one; in the worker and in the browser-check worker
// R11 a restart setting that is not a whole number of at least 1 stops the worker and is named
// R12 SECOND_LOOK_DELAY_SECONDS and CHECK_RETRY_DELAYS_SECONDS apply to the browser-check worker
// R15 a browser that cannot start or crashes is our own error: nothing is saved, the job comes back,
//     and one that keeps failing ends in browser-check-dead
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient } from './alert-helpers.mjs';
import {
  BROWSER, BROWSER_WORKER, RESTART, browserWatch, changesOf, closeBrowserCheckClient, deliver, forgetBrowserWorker,
  freshBrowserWorker, jobFor, killBrowserIn, processesIn, purge, quietScheduler, recreate, rendered, resultsOf,
  sendTo, serviceLogs, stackFiles, stopServices, theBrowserIn, waitForChecks, waitForEmpty, waitForNoBrowser,
  workerStarted,
} from './browser-check-helpers.mjs';
import {
  BUSY, assertValue, filled, later, outcomesOf, requestCount, scripted, setText,
} from './browser-helpers.mjs';
import {
  TRIES, assertNothingDead, closeDeadLetterClient, deadJobs, jobCount, waitForDeadLetter, withShortWait,
} from './dead-letter-helpers.mjs';
import {
  LONG_POLL_LEFTOVER, PLAIN_POLL_LEFTOVER, closeQueueClient, html, waitForQueueEmpty, watchRow, watchView,
} from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, sleep, sql, waitFor } from './helpers.mjs';
import { setFailureCount } from './failure-helpers.mjs';
import { checksOf, closeSchedulerQueueClient, idOf } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  closeDeadLetterClient();
  closeBrowserCheckClient();
  await cleanup();
});

const missing = html('<p>no such element</p>');

async function assertUnchanged(watch) {
  await deliver(await jobFor(watch.id));
  assert.deepEqual((await resultsOf(watch.id)).at(-1), ['unchanged', 'old', null]);
}

// Restart --------------------------------------------------------------------------------------------

test('[R9] with a limit of 2, the browser-check worker closes its browser after 2 reads and Checks go on with a new one', async () => {
  await freshBrowserWorker({ [RESTART]: '2' });
  const watch = await browserWatch('old');
  await assertUnchanged(watch);
  const first = await theBrowserIn(BROWSER_WORKER);
  await assertUnchanged(watch);
  await waitForNoBrowser(BROWSER_WORKER);
  await assertUnchanged(watch);
  const second = await theBrowserIn(BROWSER_WORKER);
  assert.notEqual(second, first);
  await assertUnchanged(watch);
  await waitForNoBrowser(BROWSER_WORKER);
  await assertUnchanged(watch);
  assert.notEqual(await theBrowserIn(BROWSER_WORKER), second);
  assert.equal((await checksOf(watch.id)).length, 5);
});

test('[R9] a read that fails counts towards the restart', async () => {
  // A new worker, so that no earlier read counts.
  forgetBrowserWorker();
  await freshBrowserWorker({ [RESTART]: '2' });
  const failing = await browserWatch(undefined, { answers: [{ body: missing }] });
  await deliver(await jobFor(failing.id));
  assert.deepEqual(await resultsOf(failing.id), [['failed', null, 'element_not_found']]);
  await theBrowserIn(BROWSER_WORKER);
  await deliver(await jobFor(failing.id));
  assert.equal((await checksOf(failing.id)).length, 2);
  await waitForNoBrowser(BROWSER_WORKER);
});

test('[R9][R11] a limit of 1 is accepted and closes the browser after every read', async () => {
  await freshBrowserWorker({ [RESTART]: '1' });
  const watch = await browserWatch('old');
  await assertUnchanged(watch);
  await waitForNoBrowser(BROWSER_WORKER);
  await assertUnchanged(watch);
  await waitForNoBrowser(BROWSER_WORKER);
});

test('[R9] with no setting, the browser of the browser-check worker stays running between reads', async () => {
  await freshBrowserWorker();
  const watch = await browserWatch('old');
  await assertUnchanged(watch);
  const first = await theBrowserIn(BROWSER_WORKER);
  await assertUnchanged(watch);
  await assertUnchanged(watch);
  assert.equal(await theBrowserIn(BROWSER_WORKER), first);
});

const recreateWorker = (settings) => recreate('worker', settings);

async function assertFirstRead(value) {
  const [{ row }] = await outcomesOf([{ name: value, markup: filled(value) }]);
  assertValue(row, value, 'browser', value);
}

test('[R9] the worker restarts its browser after the same number of first Checks, counting its own reads', async () => {
  forgetBrowserWorker();
  await freshBrowserWorker({ [RESTART]: '2' });
  await waitForQueueEmpty();
  await stopServices('worker');
  try {
    await recreateWorker({ [RESTART]: '2' });
    await sleep(LONG_POLL_LEFTOVER);
    // A read of the other worker does not count here.
    await assertUnchanged(await browserWatch('old'));
    await assertFirstRead('one');
    const first = await theBrowserIn('worker');
    await assertFirstRead('two');
    await waitForNoBrowser('worker');
    await theBrowserIn(BROWSER_WORKER);
    await assertFirstRead('three');
    assert.notEqual(await theBrowserIn('worker'), first);
  } finally {
    await stopServices('worker');
    await recreateWorker();
    await sleep(LONG_POLL_LEFTOVER);
  }
});

// Our own errors -------------------------------------------------------------------------------------

async function assertNothingSaved(id, before) {
  assert.deepEqual(await checksOf(id), [], 'a Check was saved');
  assert.deepEqual(await changesOf(id), [], 'a Change was saved');
  assert.deepEqual(await alertsOf(id), [], 'an Alert was saved');
  assert.deepEqual(await watchRow(id), before, 'the Watch changed');
}

test('[R15] a browser that cannot start saves nothing, and after 4 tries the job is in browser-check-dead', async () => {
  // Playwright looks for its browsers here, so there is none to start.
  await freshBrowserWorker({ PLAYWRIGHT_BROWSERS_PATH: '/nonexistent' });
  const { id, page } = await browserWatch('new');
  await setFailureCount(id, 4);
  await withShortWait(BROWSER, async () => {
    // A long poll that was open when the wait changed may still use the old one.
    await sleep(PLAIN_POLL_LEFTOVER);
    const job = await jobFor(id);
    const before = await watchRow(id);
    await sendTo(BROWSER, job);
    await waitForDeadLetter(BROWSER);
    assert.deepEqual(await deadJobs(BROWSER), [job]);
    await assertNothingSaved(id, before);
    assert.equal(await requestCount(page.path), 0);
    const tries = (await serviceLogs(BROWSER_WORKER)).split('\n').filter((line) => line.includes('Job failed')).length;
    assert.equal(tries, TRIES);
  });
});

test('[R15] a browser that crashes during a read saves nothing, and the job comes back and is read by a new one', async () => {
  await freshBrowserWorker();
  // A long enough wait that the job is not given out again while it is being read.
  await withShortWait(BROWSER, async () => {
    await sleep(PLAIN_POLL_LEFTOVER);
    // The browser stays busy for 12 s, which leaves time to kill it.
    const body = scripted('<div id="t"></div>', `${BUSY} ${later(12_000, setText('old'))}`);
    const { id, page } = await browserWatch(undefined, { answers: [{ body }] });
    const job = await jobFor(id);
    const before = await watchRow(id);
    await sendTo(BROWSER, job);
    await waitFor('the browser to load the page', async () => (await requestCount(page.path)) === 1, 60_000);
    await killBrowserIn(BROWSER_WORKER);
    await sleep(3000);
    await assertNothingSaved(id, before);
    assert.equal(await jobCount(BROWSER), 1, 'the job is not on the queue');
    await waitForChecks(id, 1);
    await waitForEmpty();
    assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
    assert.equal(await requestCount(page.path), 2);
    assert.ok((await processesIn(BROWSER_WORKER)).length > 0);
    await assertNothingDead(BROWSER);
  }, 20);
});

// Settings -------------------------------------------------------------------------------------------

test('[R12] the second look of a browser Check comes after SECOND_LOOK_DELAY_SECONDS', async () => {
  await freshBrowserWorker({ SECOND_LOOK_DELAY_SECONDS: '30' });
  const { id, page } = await browserWatch('new');
  await sendTo(BROWSER, await jobFor(id));
  await waitFor('the first look', async () => (await requestCount(page.path)) === 1, 60_000);
  await sleep(20_000);
  assert.equal(await requestCount(page.path), 1, 'the second look came early');
  assert.deepEqual(await checksOf(id), []);
  await waitForChecks(id, 1);
  assert.deepEqual(await resultsOf(id), [['changed', 'new', null]]);
});

test('[R12] a Failure of a browser Check is retried after the waits of CHECK_RETRY_DELAYS_SECONDS', async () => {
  await freshBrowserWorker({ CHECK_RETRY_DELAYS_SECONDS: '5000,6000,7000,8000' });
  const { id } = await browserWatch(undefined, { answers: [{ body: missing }] });
  await deliver(await jobFor(id));
  const [left] = await sql(`select extract(epoch from next_due_at - clock_timestamp()) from (${watchView(idOf(id))}) v`);
  assert.ok(Number(left) > 4900 && Number(left) <= 5000, `due in ${left} s, not in 5000 s`);
});

// The service must exit with an error that names the setting, without having started to take jobs.
async function assertRefused(service, name, value) {
  await recreate(service, { [name]: value });
  await waitFor(`${service} to exit with an error`, async () => {
    const { State } = await inspect(service);
    if (State.Status === 'running' && (await serviceLogs(service)).includes('Worker started')) {
      assert.fail(`${service} started with ${name}=${value}`);
    }
    return State.Status === 'exited' && State.ExitCode !== 0;
  }, 90_000);
  assert.ok((await serviceLogs(service)).includes(name), 'the error does not name the setting');
}

const BAD_LIMITS = [['zero', '0'], ['negative', '-1'], ['not a whole number', '1.5'], ['not a number', 'many'], ['empty', '']];
const REFUSALS = [
  ...[BROWSER_WORKER, 'worker'].flatMap((service) => BAD_LIMITS.map(([what, value]) => [service, RESTART, what, value])),
  [BROWSER_WORKER, 'BROWSER_CHECK_QUEUE_URL', 'missing', null],
  [BROWSER_WORKER, 'BROWSER_CHECK_QUEUE_URL', 'not a web address', 'not-an-address'],
  [BROWSER_WORKER, 'SECOND_LOOK_DELAY_SECONDS', 'above 900', '901'],
  [BROWSER_WORKER, 'CHECK_RETRY_DELAYS_SECONDS', 'not four waits', '1,2,3'],
];

for (const [service, name, what, value] of REFUSALS) {
  const ids = name === RESTART ? '[R11]' : name === 'BROWSER_CHECK_QUEUE_URL' ? '[R3]' : '[R12]';
  test(`${ids} the ${service} refuses to start when ${name} is ${what}`, async () => {
    await quietScheduler();
    await stopServices(service);
    forgetBrowserWorker();
    try {
      await assertRefused(service, name, value);
    } finally {
      // A worker that did start must not take the job of a later test.
      await composeOk(['stop', service], { files: stackFiles() });
      await recreate(service);
      await workerStarted(service);
      await purge(BROWSER);
    }
  });
}

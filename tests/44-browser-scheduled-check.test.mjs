// Scheduled Checks of browser Watches, through the scheduler, the browser-check queue and the
// browser-check worker with its real browser (ticket #20). Nothing is faked but the websites.
//
// R4  the browser-check-worker runs next to the other services: Debian with Node 24 like the worker,
//     no port, the browser unprivileged
// R5  browser Checks complete with check-worker stopped, plain ones with browser-check-worker stopped
// R6  a first Check completes while browser-check jobs are waiting
// R7  the browser-check worker reads one page at a time
// R8  each Check reads in a fresh browser context
// R13 the same rules as plain Checks: second look, Change, Alert, Failures, Broken, late and
//     duplicate jobs
// R14 browser reading works as in the first Check: waiting, hidden elements, reasons, headers
// R16 a Watch never switches reading method; one with no method counts as plain
// R17 a job for a Watch of the other method is dropped with a warning
// R22 a browser-check worker stopped during a read finishes the job and exits cleanly
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { alertsOf, clearInbox, closePurgeClient, messageWith } from './alert-helpers.mjs';
import {
  BROWSER, BROWSER_WORKER, PLAIN, browserWatch, changesOf, closeBrowserCheckClient, deliver, freshBrowserWorker, forgetBrowserWorker, stackFiles, workerStarted,
  inContainer, insertMethodWatch, jobFor, processesIn, purge, rendered, resultsOf, sendTo, startServices,
  stopServices, waitForChecks, waitForEmpty, warningCount,
} from './browser-check-helpers.mjs';
import {
  assertValue, filled, later, outcomesOf, requestCount, requestsTo, scripted, setAnswers, setText,
} from './browser-helpers.mjs';
import { closeDeadLetterClient, jobCount } from './dead-letter-helpers.mjs';
import { closeQueueClient, html, setPage, shopRequests, watchRow } from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, path, sql, waitFor } from './helpers.mjs';
import { setFailureCount } from './failure-helpers.mjs';
import {
  checksOf, closeSchedulerQueueClient, executionFor, idOf, insertWatch, runSchedulerOk,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  closeDeadLetterClient();
  closeBrowserCheckClient();
  await cleanup();
});

const fresh = () => freshBrowserWorker();

const methodOf = async (id) => (await watchRow(id)).reading_method;

test('[R4] the browser-check worker runs Debian with Node 24 like the worker, with no port, and its browser unprivileged', async () => {
  await fresh();
  const container = await inspect(BROWSER_WORKER);
  assert.equal(container.State.Status, 'running');
  assert.deepEqual(Object.values(container.HostConfig.PortBindings ?? {}), []);
  for (const service of [BROWSER_WORKER, 'worker']) {
    assert.match((await inContainer(service, ['cat', '/etc/os-release'])).stdout, /^ID=debian$/m, service);
    assert.match((await inContainer(service, ['node', '--version'])).stdout, /^v24\./, service);
  }
  const { id } = await browserWatch('same', { baseline: 'same' });
  await deliver(await jobFor(id));
  assert.deepEqual(await resultsOf(id), [['unchanged', 'same', null]]);
  const processes = await processesIn(BROWSER_WORKER);
  assert.ok(processes.length > 0, 'no browser runs in the browser-check worker');
  for (const { uids } of processes) assert.ok(!uids.includes(0), 'a browser process runs as root');
});

test('[R13][R14][R16] a new value on a JavaScript page, sent by the scheduler, gives one Change, one Alert, one email and a new Baseline', async () => {
  await fresh();
  await clearInbox();
  const value = `new price ${randomUUID()}`;
  const { id, page } = await browserWatch(value, { baseline: 'old price' });
  await runSchedulerOk();
  await waitForChecks(id, 1);
  await waitForEmpty();
  assert.deepEqual(await resultsOf(id), [['changed', value, null]]);
  assert.deepEqual((await changesOf(id)).map((change) => [change.old_value, change.new_value]), [['old price', value]]);
  const alerts = await alertsOf(id);
  assert.deepEqual(alerts.map((alert) => alert.type), ['change']);
  const row = await watchRow(id);
  assert.deepEqual([row.baseline, row.observed_value, row.status, row.reading_method], [value, value, 'active', 'browser']);
  assert.match((await messageWith(value)).text, /old price/);
  assert.equal(await requestCount(page.path), 2, 'not one browser load for each of the two looks');
});

test('[R13] an unchanged value, and one that is back to the Baseline on the second look, record no Change; a third value is the one that counts', async () => {
  await fresh();
  const same = await browserWatch('old');
  const flicker = await browserWatch(['glitch', 'old']);
  const moving = await browserWatch(['second', 'third']);
  for (const { id } of [same, flicker, moving]) await sendTo(BROWSER, await jobFor(id));
  await waitForEmpty();
  for (const [{ id, page }, loads] of [[same, 1], [flicker, 2]]) {
    assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
    assert.deepEqual(await changesOf(id), []);
    assert.deepEqual(await alertsOf(id), []);
    assert.equal((await watchRow(id)).baseline, 'old');
    assert.equal(await requestCount(page.path), loads);
  }
  assert.deepEqual(await resultsOf(moving.id), [['changed', 'third', null]]);
  assert.deepEqual((await changesOf(moving.id)).map((change) => change.new_value), ['third']);
});

test('[R14][R8] a scheduled browser Check makes one browser load, with the User-Agent and Accept-Language of plain reading, and waits for late content', async () => {
  await fresh();
  const body = scripted('<div id="t"></div>', later(2000, setText('came late')));
  const { id, page } = await browserWatch(undefined, { baseline: 'came late', answers: [{ body }] });
  await deliver(await jobFor(id));
  assert.deepEqual(await resultsOf(id), [['unchanged', 'came late', null]]);
  const requests = await requestsTo(page.path);
  assert.equal(requests.length, 1, 'the page was requested more than once');
  assert.match(requests[0].headers['user-agent'], /Chrome\/\d+/);
  assert.doesNotMatch(requests[0].headers['user-agent'], /Headless/);
  assert.equal(requests[0].headers['accept-language'], 'en');
});

test('[R14][R13] what the browser cannot read is one Failure with the matching reason, and no Change', async () => {
  await fresh();
  const there = rendered('there');
  const cases = [
    ['a page that is gone', 'page_gone', { status: 404, body: there }],
    ['a refused request', 'blocked', { status: 403, body: there }],
    ['a failing server', 'unreachable', { status: 500, body: there }],
    ['a broken connection', 'unreachable', { drop: true }],
    ['a missing element', 'element_not_found', { body: html('<p>nothing</p>') }],
    ['a hidden element', 'element_not_found', { body: filled('hidden', 'style="display:none"') }],
    ['a text that is too long', 'value_too_long', { body: rendered('x'.repeat(2001)) }],
  ];
  const watches = [];
  for (const [name, reason, answer] of cases) {
    const watch = await browserWatch(undefined, { answers: [answer] });
    await sendTo(BROWSER, await jobFor(watch.id));
    watches.push({ name, reason, dropped: answer.drop, ...watch });
  }
  await waitForEmpty(BROWSER, 150_000);
  for (const { name, reason, dropped, id, page } of watches) {
    assert.deepEqual(await resultsOf(id), [['failed', null, reason]], name);
    const row = await watchRow(id);
    assert.deepEqual([row.status, row.baseline, row.failure_count, row.reading_method], ['active', 'old', 1, 'browser'], name);
    assert.deepEqual(await changesOf(id), [], name);
    // A browser may ask again on its own after a broken connection.
    if (!dropped) assert.equal(await requestCount(page.path), 1, `${name}: not one load`);
  }
});

test('[R13][R18] a missing element is a Failure each time; the 5th makes the Watch Broken with one Alert, and later jobs do nothing', async () => {
  await fresh();
  const { id, page } = await browserWatch(undefined, { answers: [{ body: html('<p>nothing</p>') }] });
  for (let failure = 1; failure <= 5; failure += 1) {
    await deliver(await jobFor(id));
    const row = await watchRow(id);
    assert.deepEqual([row.failure_count, row.status], [failure, failure < 5 ? 'active' : 'broken']);
  }
  const row = await watchRow(id);
  assert.deepEqual([row.failure_reason, row.baseline, row.next_due_at], ['element_not_found', 'old', null]);
  assert.deepEqual((await alertsOf(id)).map((alert) => alert.type), ['broken']);
  assert.deepEqual(await changesOf(id), []);
  await deliver(await jobFor(id));
  assert.equal((await checksOf(id)).length, 5);
  assert.equal(await requestCount(page.path), 5);
  assert.equal((await watchRow(id)).status, 'broken');
});

test('[R13] a successful browser Check resets the count of Failures', async () => {
  await fresh();
  const { id } = await browserWatch('old');
  await setFailureCount(id, 4);
  await deliver(await jobFor(id));
  assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
  assert.equal((await watchRow(id)).failure_count, 0);
});

test('[R13] a late first look is skipped without reading, and a job delivered twice records one Check and one Change', async () => {
  await fresh();
  const late = await browserWatch('new');
  const twice = await browserWatch('new');
  await sendTo(BROWSER, await executionFor(late.id, `now() - interval '16 minutes'`));
  const job = await jobFor(twice.id);
  await sendTo(BROWSER, job);
  await sendTo(BROWSER, job);
  await waitForEmpty();
  assert.deepEqual(await resultsOf(late.id), []);
  assert.equal(await requestCount(late.page.path), 0);
  assert.deepEqual(await resultsOf(twice.id), [['changed', 'new', null]]);
  assert.equal((await changesOf(twice.id)).length, 1);
  assert.equal((await alertsOf(twice.id)).length, 1);
});

test('[R17][R16] each check worker drops a job for a Watch of the other method with a warning; no method counts as plain', async () => {
  await fresh();
  const page = await setPage(html('<span id="t">old</span>'));
  const watch = (method) => insertMethodWatch(method, { address: page.address, baseline: 'old' });
  const browser = await watch('browser');
  const plain = await watch('plain');
  const none = await watch(null);

  for (const [queue, service, dropped] of [[PLAIN, 'check-worker', [browser]], [BROWSER, BROWSER_WORKER, [plain, none]]]) {
    const before = await warningCount(service);
    const jobs = [];
    for (const id of dropped) jobs.push(await jobFor(id));
    const rows = [];
    for (const id of dropped) rows.push(await watchRow(id));
    const loads = (await shopRequests(page.path)).length;
    for (const job of jobs) await deliver(job, queue);
    for (const [index, id] of dropped.entries()) {
      assert.deepEqual(await checksOf(id), [], `${service} recorded a Check of a Watch of the other method`);
      assert.deepEqual(await watchRow(id), rows[index]);
    }
    assert.equal((await shopRequests(page.path)).length, loads, `${service} read the page`);
    assert.equal(await warningCount(service), before + dropped.length, `${service} did not warn`);
  }

  await deliver(await jobFor(browser), BROWSER);
  await deliver(await jobFor(plain), PLAIN);
  await deliver(await jobFor(none), PLAIN);
  for (const id of [browser, plain, none]) assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
  assert.deepEqual([await methodOf(browser), await methodOf(plain), await methodOf(none)], ['browser', 'plain', null]);
});

test('[R16][R17] a plain Watch whose page now needs a browser stays plain and fails', async () => {
  await fresh();
  const page = await setAnswers([{ body: rendered('old') }]);
  const id = await insertMethodWatch('plain', { address: page.address, baseline: 'old' });
  const browser = await browserWatch('old');
  await deliver(await jobFor(id), PLAIN);
  await deliver(await jobFor(browser.id));
  assert.deepEqual(await resultsOf(id), [['failed', null, 'element_not_found']]);
  assert.equal(await methodOf(id), 'plain');
  assert.deepEqual(await resultsOf(browser.id), [['unchanged', 'old', null]]);
});

test('[R8] a cookie or stored value of one Check is not there in the next', async () => {
  await fresh();
  const body = scripted('<div id="t"></div>', `
    const seen = document.cookie.includes('seen=1') || localStorage.getItem('seen') || sessionStorage.getItem('seen');
    document.cookie = 'seen=1; max-age=3600';
    localStorage.setItem('seen', '1');
    sessionStorage.setItem('seen', '1');
    ${setText('stored')}
    if (!seen) ${setText('fresh')}`);
  const { id, page } = await browserWatch(undefined, { baseline: 'fresh', answers: [{ body }] });
  await deliver(await jobFor(id));
  await deliver(await jobFor(id));
  assert.deepEqual(await resultsOf(id), [['unchanged', 'fresh', null], ['unchanged', 'fresh', null]]);
  assert.equal(await requestCount(page.path), 2);
  assert.ok(!(await requestsTo(page.path))[1].headers.cookie, 'the second Check sent a cookie');
});

test('[R7] the browser-check worker reads one page at a time', async () => {
  await fresh();
  const slow = () => browserWatch(undefined, { answers: [{ body: rendered('old'), delayMs: 4000 }] });
  const watches = [await slow(), await slow()];
  for (const { id } of watches) await sendTo(BROWSER, await jobFor(id));
  await waitForEmpty();
  const asked = [];
  for (const { id, page } of watches) {
    assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
    asked.push((await requestsTo(page.path))[0].at);
  }
  assert.ok(Math.abs(asked[1] - asked[0]) >= 3900, `the pages were read together: ${asked}`);
});

test('[R5] browser Checks complete with check-worker stopped, and plain Checks with browser-check-worker stopped', async () => {
  await fresh();
  const browser = await browserWatch('old');
  const page = await setPage(html('<span id="t">old</span>'));
  const plain = await insertWatch({ address: page.address, baseline: 'old' });
  await stopServices('check-worker');
  try {
    await deliver(await jobFor(browser.id), BROWSER);
    assert.deepEqual(await resultsOf(browser.id), [['unchanged', 'old', null]]);
  } finally {
    await startServices('check-worker');
  }
  await stopServices(BROWSER_WORKER);
  try {
    await sendTo(BROWSER, await jobFor(browser.id));
    await deliver(await jobFor(plain), PLAIN);
    assert.deepEqual(await resultsOf(plain), [['unchanged', 'old', null]]);
    assert.equal(await jobCount(BROWSER), 1, 'the browser job did not wait');
    assert.equal((await checksOf(browser.id)).length, 1);
  } finally {
    await startServices(BROWSER_WORKER);
  }
  await waitForChecks(browser.id, 2);
});

test('[R6] a first Check that needs the browser completes while browser-check jobs are waiting', async () => {
  await fresh();
  await stopServices(BROWSER_WORKER);
  try {
    for (let count = 0; count < 20; count += 1) await sendTo(BROWSER, await jobFor(randomUUID()));
    const [{ row }] = await outcomesOf([{ name: 'first Check', markup: filled('ahead of the others') }]);
    assertValue(row, 'ahead of the others', 'browser');
    assert.equal(await jobCount(BROWSER), 20, 'a browser-check job was taken');
  } finally {
    await purge(BROWSER);
    await startServices(BROWSER_WORKER);
  }
});

// The worker runs here as compose.yaml starts it, so that the stop signal has to find its way to it.
test('[R22] a browser-check worker stopped during a read finishes the job and exits cleanly', async () => {
  await fresh();
  const asInCompose = [...stackFiles(), path('tests', 'compose.browser-check-source.yaml')];
  await stopServices(BROWSER_WORKER);
  forgetBrowserWorker();
  await composeOk(['up', '-d', '--no-deps', '--force-recreate', BROWSER_WORKER], { files: asInCompose });
  await workerStarted(BROWSER_WORKER);
  assert.match((await inspect(BROWSER_WORKER)).Config.Cmd.join(' '), /start:browser-check-worker/);
  // The value appears 3 s after load, well within the 10 s that a stop allows.
  const body = scripted('<div id="t"></div>', later(3000, setText('old')));
  const { id, page } = await browserWatch(undefined, { answers: [{ body }] });
  await sendTo(BROWSER, await jobFor(id));
  await waitFor('the browser to load the page', async () => (await requestCount(page.path)) === 1, 60_000);
  await stopServices(BROWSER_WORKER);
  try {
    const { State } = await inspect(BROWSER_WORKER);
    assert.deepEqual([State.Status, State.ExitCode], ['exited', 0]);
    assert.deepEqual(await resultsOf(id), [['unchanged', 'old', null]]);
    assert.equal(await jobCount(BROWSER), 0, 'the finished job was not deleted');
  } finally {
    // The next test that needs the worker recreates it from the built code.
    forgetBrowserWorker();
  }
});

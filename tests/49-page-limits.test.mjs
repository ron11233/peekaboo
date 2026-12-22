// Limits on page load time and size (ticket #22): 30 seconds and 5 MiB for one read, by either
// method, and no images, video or fonts in the browser. Through the readers inside the containers,
// the API, the queues and the workers with their real browser. Nothing is faked but the websites.
//
// R1  a plain read that gets no answer within 30 seconds is unreachable (the browser's 30 seconds are
//     tested in tests/41-browser-first-check.test.mjs)
// R2  a plain read refuses an answer that declares a Content-Length over 5 MiB, before its body
// R3  a plain read counts unpacked bytes as they arrive, and stops the moment 5 MiB is passed
// R4  a plain page of exactly 5 MiB, packed or not, is read
// R5  page_too_large is a Failure reason; a plain page_too_large first Check does not try the browser
// R6  a browser read counts what the proxy passes back, and ends at once with page_too_large past
//     5 MiB, even with the element there
// R7  the browser drops images, video and fonts: they are never requested and do not count
// R8  scheduled Checks record page_too_large as a Failure that raises the failure count
// R9  the email of a Watch Broken by page_too_large says "the page is larger than 5 MB"
// R10 the migration adds page_too_large to both constraints and rolls back to unreachable
//
// Contracts used inside the containers: dist/first-check/read-page.js exports readPagePlain, and
// dist/first-check/browser-page-reader.js exports BrowserPageReader (new (restartAfter), readPage,
// onModuleDestroy). The step shop's answers take padBytes and gzip.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient, messageWith } from './alert-helpers.mjs';
import {
  BROWSER, PLAIN, closeBrowserCheckClient, insertMethodWatch, jobFor, quietScheduler, resultsOf, sendTo,
  stackFiles, waitForEmpty,
} from './browser-check-helpers.mjs';
import {
  assertReason, assertValue, requestCount, scripted, setAnswers, waitForResult, watchOn,
} from './browser-helpers.mjs';
import { closeDeadLetterClient } from './dead-letter-helpers.mjs';
import { closeQueueClient, html, waitForQueueEmpty, watchRow } from './first-check-helpers.mjs';
import { composeOk, sql, trySql } from './helpers.mjs';
import { setFailureCount } from './failure-helpers.mjs';
import { checksOf, closeSchedulerQueueClient, insertWatch } from './scheduler-helpers.mjs';

const MIB = 1024 * 1024;
const LIMIT = 5 * MIB;
const TOO_LARGE = 'page_too_large';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  closeDeadLetterClient();
  closeBrowserCheckClient();
  await composeOk(['down', '--remove-orphans', '-v'], { files: stackFiles() }).catch(() => {});
});

// Scripts inside a container -----------------------------------------------------------------------

const PLAIN_READER = `const { readPagePlain: read } = await import('/app/dist/first-check/read-page.js');`;
const BROWSER_READER = `
const { BrowserPageReader } = await import('/app/dist/first-check/browser-page-reader.js');
const reader = new BrowserPageReader(100);
const read = reader.readPage;
`;

// Reads each address in turn with `setup`'s `read`, in `service`, and returns for each its value or
// reason and how many milliseconds it took. `warmUp` is read first and left out, so that starting a
// browser does not count.
async function readIn(service, setup, addresses, { warmUp, close = '' } = {}) {
  const script = `
    ${setup}
    ${warmUp ? `await read(${JSON.stringify(warmUp)}, '#t');` : ''}
    const results = [];
    for (const address of ${JSON.stringify(addresses)}) {
      const began = Date.now();
      const result = await read(address, '#t');
      results.push({ outcome: result.ok ? result.text : result.reason, ms: Date.now() - began });
    }
    ${close}
    console.log(JSON.stringify(results));
    process.exit(0);`;
  const { stdout } = await composeOk(
    ['exec', '-T', service, 'node', '--input-type=module', '-e', script], { files: stackFiles(), timeout: 300_000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
const readPlain = (addresses) => readIn('check-worker', PLAIN_READER, addresses);
const readBrowser = async (addresses) =>
  readIn('worker', BROWSER_READER, addresses, {
    warmUp: (await setAnswers([{ body: html('<div id="t">warm</div>') }])).address,
    close: 'await reader.onModuleDestroy();',
  });

// Pages --------------------------------------------------------------------------------------------

const KEPT = 'kept';
const withElement = html(`<div id="t">${KEPT}</div>`);
const page = async (answer) => (await setAnswers([{ body: withElement, ...answer }])).address;
// A body that the step shop sends without a Content-Length.
const CHUNKED = { 'transfer-encoding': 'chunked' };

// Reads `cases` ([name, address, expected outcome]) and checks each outcome.
function assertOutcomes(results, cases) {
  assert.equal(results.length, cases.length);
  cases.forEach(([name, , expected], index) => assert.equal(results[index].outcome, expected, name));
}

// A page whose element is already there and whose script downloads `path` from the step shop.
const downloading = (pagePath) =>
  scripted(`<div id="t">${KEPT}</div>`, `fetch('/${pagePath}').then((answer) => answer.text()).catch(() => {});`);

// A page whose element only its script fills, once `pagePath` has been downloaded, so that a plain
// request finds it empty and a first Check tries the browser.
const fillingAfter = (pagePath, text) =>
  scripted('<div id="t"></div>', `fetch('/${pagePath}').then((answer) => answer.text())
    .then(() => { document.getElementById('t').textContent = ${JSON.stringify(text)}; });`);

// Plain reading ------------------------------------------------------------------------------------

test('[R1] a plain read of a page that never answers is unreachable after about 30 seconds', async () => {
  await quietScheduler();
  const silent = (await setAnswers([{ hang: true }])).address;
  const [result] = await readPlain([silent]);
  assert.equal(result.outcome, 'unreachable');
  assert.ok(result.ms >= 29_000 && result.ms <= 35_000, `the read took ${result.ms} ms`);
});

test('[R2][R3][R4] plain reading refuses pages over 5 MiB, packed or not, and reads one of exactly 5 MiB', async () => {
  await quietScheduler();
  const cases = [
    ['6 MiB with a Content-Length', await page({ padBytes: 6 * MIB }), TOO_LARGE],
    ['6 MiB without a Content-Length', await page({ padBytes: 6 * MIB, headers: CHUNKED }), TOO_LARGE],
    ['a small gzip answer that unpacks to 6 MiB', await page({ padBytes: 6 * MIB, gzip: true }), TOO_LARGE],
    ['one byte over 5 MiB without a Content-Length', await page({ padBytes: LIMIT + 1, headers: CHUNKED }), TOO_LARGE],
    ['exactly 5 MiB with a Content-Length', await page({ padBytes: LIMIT }), KEPT],
    ['exactly 5 MiB without a Content-Length', await page({ padBytes: LIMIT, headers: CHUNKED }), KEPT],
    ['a gzip answer that unpacks to exactly 5 MiB', await page({ padBytes: LIMIT, gzip: true }), KEPT],
    ['a small page', await page({}), KEPT],
  ];
  assertOutcomes(await readPlain(cases.map(([, address]) => address)), cases);
});

test('[R2][R3] plain reading stops at once: it does not wait for the rest of a declared or unpacked body', async () => {
  await quietScheduler();
  // Both answers send less than they declare, so a read that waited for the rest would end only with
  // the time limit, as unreachable.
  const cases = [
    ['a Content-Length over 5 MiB with a small body', await page({ headers: { 'content-length': String(6 * MIB) } }), TOO_LARGE],
    ['a gzip answer that unpacks past 5 MiB before its declared end',
      await page({ padBytes: 6 * MIB, gzip: true, headers: { 'content-length': '2000000' } }), TOO_LARGE],
    ['a small page', await page({}), KEPT],
  ];
  const results = await readPlain(cases.map(([, address]) => address));
  assertOutcomes(results, cases);
  for (const [index, [name]] of cases.entries()) assert.ok(results[index].ms < 10_000, `${name}: ${results[index].ms} ms`);
});

test('[R5] a first Check of a page over 5 MiB is page_too_large without the browser, and one under 5 MiB is read', async () => {
  await quietScheduler();
  const large = await setAnswers([{ body: withElement, padBytes: 6 * MIB }]);
  const under = await setAnswers([{ body: withElement, padBytes: LIMIT - 1000 }]);
  const tooLarge = await watchOn(large.address);
  const read = await watchOn(under.address);
  assertReason(await waitForResult(tooLarge.id), TOO_LARGE, 'a page over 5 MiB');
  assertValue(await waitForResult(read.id), KEPT, 'plain', 'a page under 5 MiB');
  await waitForQueueEmpty();
  // A browser read would have asked for the page a second time.
  assert.equal(await requestCount(large.path), 1, 'the browser read the large page');
});

// Browser reading ----------------------------------------------------------------------------------

test('[R6] a browser read past 5 MiB ends at once with page_too_large, even with the element there', async () => {
  await quietScheduler();
  const big = await setAnswers([{ body: '', padBytes: 6 * MIB }]);
  // Declares more than it sends, so the download never ends by itself.
  const endless = await setAnswers([{ body: '', padBytes: 6 * MIB, headers: { 'content-length': String(7 * MIB) } }]);
  const small = await setAnswers([{ body: '', padBytes: 4 * MIB }]);
  const cases = [
    ['a small page whose script downloads 6 MiB', (await setAnswers([{ body: downloading(big.path) }])).address, TOO_LARGE],
    ['a small page whose script downloads 6 MiB that never ends',
      (await setAnswers([{ body: downloading(endless.path) }])).address, TOO_LARGE],
    ['a page of 6 MiB itself', await page({ padBytes: 6 * MIB }), TOO_LARGE],
    ['a small page whose script downloads 4 MiB', (await setAnswers([{ body: downloading(small.path) }])).address, KEPT],
  ];
  const results = await readBrowser(cases.map(([, address]) => address));
  assertOutcomes(results, cases);
  for (const [index, [name]] of cases.slice(0, 3).entries()) {
    assert.ok(results[index].ms < 10_000, `${name}: ${results[index].ms} ms`);
  }
  assert.equal(await requestCount(big.path), 1, 'the script did not download the large file');
});

test('[R5][R6] a first Check whose browser read passes 5 MiB is page_too_large, and one under 5 MiB is read', async () => {
  await quietScheduler();
  const big = await setAnswers([{ body: '', padBytes: 6 * MIB }]);
  const small = await setAnswers([{ body: '', padBytes: 4 * MIB }]);
  const tooLarge = await watchOn((await setAnswers([{ body: fillingAfter(big.path, 'heavy') }])).address);
  const read = await watchOn((await setAnswers([{ body: fillingAfter(small.path, 'light') }])).address);
  assertReason(await waitForResult(tooLarge.id), TOO_LARGE, 'a browser read over 5 MiB');
  assertValue(await waitForResult(read.id), 'light', 'browser', 'a browser read under 5 MiB');
  await waitForQueueEmpty();
  assert.ok(await requestCount(big.path) >= 1, 'the browser did not download the large file');
});

test('[R7] the browser requests no images, video or fonts, so large ones neither count nor stop the read', async () => {
  await quietScheduler();
  const heavy = async () => (await setAnswers([{ body: '', padBytes: 6 * MIB }])).path;
  const [image, background, video, font] = [await heavy(), await heavy(), await heavy(), await heavy()];
  const probe = await setAnswers([{ body: 'probe' }]);
  const markup = scripted(`
    <style>
      @font-face { font-family: Heavy; src: url('/${font}') format('woff2'); }
      body { font-family: Heavy, sans-serif; }
      #bg { width: 50px; height: 50px; background-image: url('/${background}'); }
    </style>
    <img src="/${image}" width="50" height="50">
    <div id="bg">text in the font</div>
    <video src="/${video}" preload="auto" autoplay muted></video>
    <div id="t"></div>`,
  `fetch('/${probe.path}').then((answer) => answer.text())
    .then((text) => { document.getElementById('t').textContent = 'read with ' + text; });`);
  const { id } = await watchOn((await setAnswers([{ body: markup }])).address);
  assertValue(await waitForResult(id), 'read with probe', 'browser', 'a page with large images, video and a font');
  await waitForQueueEmpty();
  assert.equal(await requestCount(probe.path), 1, 'the script of the page made no request');
  for (const [name, pagePath] of [['image', image], ['background image', background], ['video', video], ['font', font]]) {
    assert.equal(await requestCount(pagePath), 0, `the ${name} was requested`);
  }
});

// Scheduled Checks ---------------------------------------------------------------------------------

test('[R8] scheduled Checks by both methods record page_too_large as a Failure and count it', async () => {
  await quietScheduler();
  const big = await setAnswers([{ body: '', padBytes: 6 * MIB }]);
  const cases = [
    ['plain', PLAIN, await page({ padBytes: 6 * MIB })],
    ['browser', BROWSER, (await setAnswers([{ body: downloading(big.path) }])).address],
  ];
  const watches = [];
  for (const [method, queue, address] of cases) {
    const id = await insertMethodWatch(method, { address, baseline: 'old' });
    watches.push({ method, id });
    await sendTo(queue, await jobFor(id));
  }
  await waitForEmpty(PLAIN);
  await waitForEmpty(BROWSER, 150_000);
  for (const { method, id } of watches) {
    assert.deepEqual(await resultsOf(id), [['failed', null, TOO_LARGE]], method);
    const row = await watchRow(id);
    assert.deepEqual([row.status, row.baseline, row.failure_count], ['active', 'old', 1], method);
  }
});

test('[R8][R9] the 5th page_too_large in a row makes the Watch Broken, and its email says the page is larger than 5 MB', async () => {
  await quietScheduler();
  const baseline = `last value ${randomUUID()}`;
  const id = await insertMethodWatch('plain', { address: await page({ padBytes: 6 * MIB }), baseline });
  await setFailureCount(id, 4);
  await sendTo(PLAIN, await jobFor(id));
  await waitForEmpty(PLAIN);
  assert.equal((await checksOf(id)).length, 1);
  const row = await watchRow(id);
  assert.deepEqual([row.status, row.failure_reason, row.next_due_at], ['broken', TOO_LARGE, null]);
  assert.deepEqual((await alertsOf(id)).map((alert) => alert.type), ['broken']);
  const message = await messageWith(baseline, 60_000);
  const wording = 'the page is larger than 5 MB';
  assert.ok(message.text.includes(wording), message.text);
  assert.ok(message.html.includes(wording), message.html);
});

// The migration ------------------------------------------------------------------------------------

// Reverts a migration: keep this test last.
test('[R10] both constraints accept page_too_large, and rolling back turns it into unreachable', async () => {
  await quietScheduler();
  const id = await insertWatch({ status: 'pending', observed: null, baseline: null, due: null });
  const setWatch = (reason) => trySql(`update watches set failure_reason = '${reason}' where id = '${id}'`);
  const setCheck = (reason) => trySql(`insert into checks (watch_id, due_at, result, failure_reason)
    values ('${id}', clock_timestamp(), 'failed', '${reason}')`);
  const reasons = async () => [
    (await watchRow(id)).failure_reason, ...(await checksOf(id)).map((check) => check.failure_reason),
  ];
  for (const result of [await setWatch(TOO_LARGE), await setCheck(TOO_LARGE)]) assert.equal(result.code, 0, result.output);
  assert.deepEqual(await reasons(), [TOO_LARGE, TOO_LARGE]);

  const typeorm = (args) => composeOk(['run', '--rm', '--no-deps', 'migrate', ...args], { files: stackFiles() });
  // Back to the schema before page_too_large, past any migration of a later ticket.
  for (let n = 0; n < 10 && (await reasons()).includes(TOO_LARGE); n += 1) {
    await typeorm(['npx', 'typeorm', 'migration:revert', '-d', 'dist/database/data-source.js']);
  }
  assert.deepEqual(await reasons(), ['unreachable', 'unreachable']);
  for (const result of [await setWatch(TOO_LARGE), await setCheck(TOO_LARGE)]) {
    assert.notEqual(result.code, 0, 'page_too_large was accepted after the rollback');
  }
  // The older reasons are still accepted.
  assert.equal((await setWatch('address_not_allowed')).code, 0);

  await typeorm(['npm', 'run', 'migration:run']);
  for (const result of [await setWatch(TOO_LARGE), await setCheck(TOO_LARGE)]) assert.equal(result.code, 0, result.output);
  assert.equal((await watchRow(id)).failure_reason, TOO_LARGE);
});

// More pages for the browser reading of a first Check (ticket #19), added with the implementation,
// through the same stack as tests/41-browser-first-check.test.mjs.
//
// R1  a page whose content security policy forbids eval is still read
// R4  an element with display: contents is visible, unless it is not displayed
// R5  a page that moves to another address by script is read there
// R6  a script that never ends does not block the worker
// R17 the worker as compose.yaml starts it, stopped during a browser read, finishes the job and exits
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  addElement, assertReason, assertValue, filled, later, outcomesOf, requestCount, scripted, setAnswers, setText,
  startBrowserStack, watchOn,
} from './browser-helpers.mjs';
import { LONG_POLL_LEFTOVER, closeQueueClient, watchRow, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, logs, sleep, waitFor } from './helpers.mjs';

let stack;
const started = () => (stack ??= startBrowserStack());
after(async () => {
  closeQueueClient();
  await cleanup();
});

async function assertOutcome(page, value, reason, what) {
  const [{ row }] = await outcomesOf([{ name: what, ...page }]);
  if (reason) assertReason(row, reason, what);
  else assertValue(row, value, 'browser', what);
}

test('[R4] an element with display: contents is visible, unless something around it is not displayed', async () => {
  await started();
  const contents = '<div id="t" style="display:contents"></div>';
  await assertOutcome({ markup: scripted(contents, setText('19.99')) }, '19.99', undefined, 'display contents');
  await assertOutcome(
    { markup: scripted(`<div style="display:none">${contents}</div>`, setText('19.99')) },
    undefined, 'element_not_found', 'in a parent that is not displayed');
  await assertOutcome(
    { markup: scripted('<details></details>', `document.querySelector('details').innerHTML = '<div id="t">19.99</div>';`) },
    undefined, 'element_not_found', 'in a closed details');
});

test('[R1] a page whose content security policy forbids eval is still read', async () => {
  await started();
  const headers = { 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'" };
  await assertOutcome({ answers: [{ headers, body: filled('19.99') }] }, '19.99', undefined, 'strict policy');
});

test('[R5] a page that moves to another address by script is read there', async () => {
  await started();
  const target = await setAnswers([{ body: filled('moved by script') }]);
  await assertOutcome(
    { markup: scripted('', later(1000, `location.href = '/${target.path}';`)) },
    'moved by script', undefined, 'moved after 1 s');
});

test('[R6] a page whose script never ends after load is element_not_found, and the next page is read', async () => {
  await started();
  const endless = scripted('', `addEventListener('load', () => setTimeout(() => { for (;;) {} }, 0));`);
  const asked = Date.now();
  await assertOutcome({ markup: endless }, undefined, 'element_not_found', 'endless script');
  assert.ok(Date.now() - asked < 60_000, 'the endless script held the worker for too long');
  await assertOutcome({ markup: scripted('', addElement('still working')) }, 'still working', undefined, 'the next page');
});

// The other tests run the built worker directly (compose.fake-shop.yaml). This one runs the command
// of compose.yaml, so that the stop signal has to find its way to the worker.
test('[R17] the worker of compose.yaml, stopped during a browser read, finishes the job and exits cleanly', async () => {
  await started();
  const recreate = (options) => composeOk(['up', '-d', '--no-deps', '--force-recreate', 'worker'], options);
  // A long poll that the old worker left open would take the job.
  await composeOk(['stop', 'worker'], { files: withShop() });
  await sleep(LONG_POLL_LEFTOVER);
  try {
    await recreate();
    await waitFor('the worker to start', async () => (await logs('worker')).includes('Worker started'), 120_000);
    // The value appears 3 s after load, well within the 10 s that a stop allows.
    const page = await setAnswers([{ body: scripted('<div id="t"></div>', later(3000, setText('finished'))) }]);
    const { id } = await watchOn(page.address);
    await waitFor('the browser to load the page', async () => (await requestCount(page.path)) === 2, 60_000);
    await composeOk(['stop', 'worker']);
    const { State } = await inspect('worker');
    assertValue(await watchRow(id), 'finished', 'browser', 'the job that was being handled');
    assert.deepEqual([State.Status, State.ExitCode], ['exited', 0]);
  } finally {
    await recreate({ files: withShop() });
  }
});

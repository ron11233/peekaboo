// Shared helpers for the tests of first Checks with the browser (ticket #19): the step shop, whose
// answers can differ from request to request, the outcome of a first Check, and the browser
// processes inside the worker.
//
// What the tests expect, besides what earlier tickets built:
//   watches.reading_method   'plain' or 'browser' together with a value, otherwise null
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createWatchOn, html, newSession, startFirstCheckStack, waitForQueueEmpty, watchRow, withShop,
} from './first-check-helpers.mjs';
import { composeOk, path, waitFor } from './helpers.mjs';

const CONTROL = 'http://127.0.0.1:8082/_control';
export const STEP_SHOP = 'http://step-shop:8080';
const STEP_SHOP_FILE = path('tests', 'compose.step-shop.yaml');

const control = (route, options = {}) => fetch(`${CONTROL}/${route}`, { ...options, signal: AbortSignal.timeout(5000) });

// The first Check stack with the step shop added.
export async function startBrowserStack() {
  await startFirstCheckStack();
  await composeOk(['up', '-d', '--no-deps', 'step-shop'], { files: [...withShop(), STEP_SHOP_FILE] });
  await waitFor('the step shop to answer', async () => {
    try {
      return (await control('requests/x')).ok;
    } catch {
      return false;
    }
  }, 60_000);
}

// The step shop ------------------------------------------------------------------------------------

export const newPath = () => `page-${randomUUID()}`;

// Sets the answers of a page, by default under a new path. Returns the path and the address.
export async function setAnswers(answers, pagePath = newPath()) {
  const response = await control(`pages/${pagePath}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ answers }),
  });
  assert.equal(response.status, 204, 'the step shop refused the page');
  return { path: pagePath, address: `${STEP_SHOP}/${pagePath}` };
}

export const requestsTo = async (pagePath) => (await control(`requests/${pagePath}`)).json();
export const requestCount = async (pagePath) => (await requestsTo(pagePath)).length;

// A page with this body whose script runs once the body is there.
export const scripted = (body, script) => html(`${body}<script>${script}</script>`);
// Sets the text of #t, which a plain request then reads as empty.
export const filled = (text, attributes = '') =>
  scripted(`<div id="t" ${attributes}></div>`, `document.getElementById('t').textContent = ${JSON.stringify(text)};`);
// Runs `script` after `ms`.
export const later = (ms, script) => `setTimeout(() => { ${script} }, ${ms});`;
export const setText = (text) => `document.getElementById('t').textContent = ${JSON.stringify(text)};`;
export const addElement = (text) => `document.body.insertAdjacentHTML('beforeend', '<div id="t">${text}</div>');`;
// Keeps the network from ever being quiet.
export const BUSY = `setInterval(() => fetch('/tick').catch(() => {}), 100);`;

// Watches ------------------------------------------------------------------------------------------

// A Watch of a new User, so that the limits per User do not matter.
export async function watchOn(address, selector = '#t') {
  const session = await newSession();
  return { session, id: await createWatchOn(session, address, selector) };
}

// The row of the Watch once its first Check has stored a value or a reason.
export async function waitForResult(id, timeout = 90_000) {
  let row;
  await waitFor(`the first Check of Watch ${id} to store a value or a reason`, async () => {
    row = await watchRow(id);
    assert.ok(row, 'the Watch is gone');
    return row.observed_value !== null || row.failure_reason !== null;
  }, timeout);
  return row;
}

// Creates a Watch for each case and returns each with its row once its job is done.
// A case: { name, markup or answers, selector, address }.
export async function outcomesOf(cases) {
  const launched = [];
  for (const one of cases) {
    const page = one.address ? { address: one.address } : await setAnswers(one.answers ?? [{ body: one.markup }]);
    launched.push({ one, page, ...(await watchOn(page.address, one.selector)) });
  }
  const results = [];
  for (const watch of launched) results.push({ ...watch, row: await waitForResult(watch.id) });
  await waitForQueueEmpty();
  return results;
}

export function assertValue(row, value, method, what) {
  assert.deepEqual(
    [row.status, row.observed_value, row.failure_reason, row.reading_method],
    ['pending', value, null, method], what);
}

export function assertReason(row, reason, what) {
  assert.deepEqual(
    [row.status, row.observed_value, row.failure_reason, row.reading_method],
    ['pending', null, reason, null], what);
}

// The browser ----------------------------------------------------------------------------------------

const LIST_BROWSERS = `
const fs = require('fs');
const found = fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)).flatMap((pid) => {
  try {
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
    const uids = /Uid:\\s+(.*)/.exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8'))[1].split(/\\s+/).map(Number);
    return /headless[_-]shell|chrom/i.test(args[0]) ? [{ pid: Number(pid), uids, args: args.join(' ') }] : [];
  } catch {
    return [];
  }
});
console.log(JSON.stringify(found));
`;

const inWorker = (script) => composeOk(['exec', '-T', 'worker', 'node', '-e', script], { files: withShop() });

// The Chromium processes inside the worker container.
export const browserProcesses = async () => JSON.parse((await inWorker(LIST_BROWSERS)).stdout);
// The processes that are a browser of their own, not a helper of one.
export const mainBrowsers = (processes) => processes.filter(({ args }) => !args.includes('--type='));

export async function killBrowser() {
  const pids = (await browserProcesses()).map(({ pid }) => pid);
  assert.ok(pids.length > 0, 'there is no browser to kill');
  await inWorker(`for (const pid of ${JSON.stringify(pids)}) { try { process.kill(pid, 'SIGKILL'); } catch {} }`);
}

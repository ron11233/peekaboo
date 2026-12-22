// Shared helpers for the tests of scheduled Checks with the browser (ticket #20): the browser-check
// queue read directly, the browser-check worker recreated with other settings, browser Watches put in
// the database with SQL, and the browser processes inside a container.
//
// What the tests expect, besides what earlier tickets built:
//   the service browser-check-worker, as compose.yaml starts it
//   the queues browser-check and browser-check-dead
//   the settings BROWSER_CHECK_QUEUE_URL and BROWSER_RESTART_AFTER_PAGES
import assert from 'node:assert/strict';
import {
  DeleteMessageCommand, PurgeQueueCommand, ReceiveMessageCommand, SQSClient, SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { newPath, setAnswers, startBrowserStack } from './browser-helpers.mjs';
import { jobCount, urlOf } from './dead-letter-helpers.mjs';
import { PLAIN_POLL_LEFTOVER, html, withShop } from './first-check-helpers.mjs';
import { composeOk, path, sleep, sql, waitFor, withSettings } from './helpers.mjs';
import { checksOf, executionFor, idOf, insertWatch, resetState } from './scheduler-helpers.mjs';

export const BROWSER = 'browser-check';
export const PLAIN = 'plain-check';
export const BROWSER_WORKER = 'browser-check-worker';
export const RESTART = 'BROWSER_RESTART_AFTER_PAGES';

// Settings from the developer's shell must not change what the tests see.
for (const name of [RESTART, 'SECOND_LOOK_DELAY_SECONDS', 'CHECK_RETRY_DELAYS_SECONDS']) delete process.env[name];

// Every Compose file of these tests.
export const stackFiles = (files = [path('compose.yaml')]) => [...withShop(files), path('tests', 'compose.step-shop.yaml')];

// The stack ----------------------------------------------------------------------------------------

export const workerStarted = (service, timeout = 120_000) =>
  waitFor(`${service} to start`, async () => (await serviceLogs(service)).includes('Worker started'), timeout);

export const serviceLogs = async (service) =>
  (await composeOk(['logs', '--no-color', service], { files: stackFiles() })).output;

export const warningCount = async (service) =>
  (await serviceLogs(service)).split('\n').filter((line) => line.includes('WARN')).length;

let stack;
export const startedStack = () =>
  (stack ??= (async () => {
    await startBrowserStack();
    await workerStarted(BROWSER_WORKER);
  })());

export const stopServices = async (...services) => {
  await composeOk(['stop', ...services], { files: stackFiles() });
  // A long poll that a stopped worker left open would still take the next job.
  await sleep(PLAIN_POLL_LEFTOVER);
};

export const startServices = (...services) => composeOk(['start', ...services], { files: stackFiles() });

// The scheduler stopped, so that the tests alone decide when jobs are sent.
let quiet;
export const quietScheduler = () =>
  (quiet ??= (async () => {
    await startedStack();
    await stopServices('scheduler');
  })());

// Recreates a service with these settings. Does not wait for it.
export const recreate = (service, settings = {}) => {
  const up = (files) => composeOk(['up', '-d', '--no-deps', '--force-recreate', service], { files: stackFiles(files) });
  return Object.keys(settings).length === 0 ? up() : withSettings(service, settings, up);
};

// The browser-check worker's settings as text, or undefined when it may run with anything.
let current;
export const forgetBrowserWorker = () => (current = undefined);

// No Watches, no jobs, and a browser-check worker with these settings. A second look comes after 3
// seconds unless the settings say otherwise.
export async function freshBrowserWorker(settings = {}) {
  await quietScheduler();
  const wanted = JSON.stringify(settings);
  const replace = current !== wanted;
  if (replace) await stopServices(BROWSER_WORKER);
  await resetState();
  await purge(BROWSER);
  await purge(PLAIN);
  if (!replace) return;
  current = undefined;
  await recreate(BROWSER_WORKER, { SECOND_LOOK_DELAY_SECONDS: '3', ...settings });
  await workerStarted(BROWSER_WORKER);
  current = wanted;
}

// The queues ---------------------------------------------------------------------------------------

const client = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  // Queue URLs carry a public host name: keep calling the local address.
  useQueueUrlAsEndpoint: false,
  maxAttempts: 1,
});
export const closeBrowserCheckClient = () => client.destroy();
const send = (command) => client.send(command, { abortSignal: AbortSignal.timeout(20_000) });

export const purge = async (queue) => send(new PurgeQueueCommand({ QueueUrl: await urlOf(queue) }));

export const sendTo = async (queue, job) =>
  send(new SendMessageCommand({ QueueUrl: await urlOf(queue), MessageBody: JSON.stringify(job) }));

// Takes every job off a queue and deletes it. Only for a queue whose worker is stopped.
export async function takeFrom(queue) {
  const url = await urlOf(queue);
  const jobs = [];
  for (let empty = 0; empty < 2;) {
    const { Messages = [] } = await send(new ReceiveMessageCommand({
      QueueUrl: url, MaxNumberOfMessages: 10, VisibilityTimeout: 120, WaitTimeSeconds: 1,
    }));
    empty = Messages.length === 0 ? empty + 1 : 0;
    for (const message of Messages) {
      jobs.push(JSON.parse(message.Body));
      await send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: message.ReceiptHandle }));
    }
  }
  return jobs;
}

// Waits until the queue holds no job, waiting, being handled or delayed, twice in a row.
export async function waitForEmpty(queue = BROWSER, timeout = 90_000) {
  let empty = 0;
  await waitFor(`the ${queue} queue to be empty`, async () => {
    empty = (await jobCount(queue)) === 0 ? empty + 1 : 0;
    if (empty < 2) await sleep(1000);
    return empty >= 2;
  }, timeout);
}

// A job that is newer than every job made before it, and not late.
export const jobFor = (watchId) => executionFor(watchId, 'clock_timestamp()');

// Sends the job and waits until nothing is left on the queue, a second look included.
export async function deliver(job, queue = BROWSER) {
  await sendTo(queue, job);
  await waitForEmpty(queue);
}

// Watches ------------------------------------------------------------------------------------------

// Changes the Watch's reading method, and the queue of its job if it has one.
export async function setMethod(id, method) {
  await sql(`update watches set reading_method = ${method === null ? 'null' : `'${method}'`} where ${idOf(id)}`);
  await sql(`update jobs set queue = '${method === 'browser' ? 'browser-check' : 'plain-check'}'
    where params @> jsonb_build_object('watchId', '${id}'::text) and task_id = 'page-check'`);
}

// A Watch with a reading method, see `insertWatch` for the other options.
export const insertMethodWatch = (method, options = {}) => insertWatch({ ...options, method });

// An element that only a script fills in: a plain request finds it empty.
export const rendered = (value) =>
  html(`<div id="t"></div><script>document.getElementById('t').textContent = ${JSON.stringify(value)};</script>`);

// An Active browser Watch on a new page of the step shop. `values` are what the page shows, request
// by request, the last one from then on.
export async function browserWatch(values, { baseline = 'old', answers, ...options } = {}) {
  const page = await setAnswers(answers ?? [values].flat().map((value) => ({ body: rendered(value) })), newPath());
  const id = await insertMethodWatch('browser', { address: page.address, baseline, ...options });
  return { id, page };
}

export const resultsOf = async (id) =>
  (await checksOf(id)).map((check) => [check.result, check.value, check.failure_reason]);

export const changesOf = async (id) =>
  (await sql(`select row_to_json(c) from changes c where watch_id = '${id}' order by created_at`))
    .map((row) => JSON.parse(row));

export const waitForChecks = (id, count, timeout = 90_000) =>
  waitFor(`${count} Check(s) of Watch ${id}`, async () => (await checksOf(id)).length >= count, timeout);

// The browser --------------------------------------------------------------------------------------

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

export const inContainer = (service, command) =>
  composeOk(['exec', '-T', service, ...command], { files: stackFiles() });

export const processesIn = async (service) =>
  JSON.parse((await inContainer(service, ['node', '-e', LIST_BROWSERS])).stdout);

// The pids of the processes that are a browser of their own, not a helper of one.
export const browsersIn = async (service) =>
  (await processesIn(service)).filter(({ args }) => !args.includes('--type=')).map(({ pid }) => pid);

export const waitForNoBrowser = (service) =>
  waitFor(`the browser of ${service} to be closed`, async () => (await processesIn(service)).length === 0, 20_000);

export async function theBrowserIn(service) {
  const pids = await browsersIn(service);
  assert.equal(pids.length, 1, `${service} does not run exactly one browser: ${pids}`);
  return pids[0];
}

export async function killBrowserIn(service) {
  const pids = (await processesIn(service)).map(({ pid }) => pid);
  assert.ok(pids.length > 0, 'there is no browser to kill');
  await inContainer(service,
    ['node', '-e', `for (const pid of ${JSON.stringify(pids)}) { try { process.kill(pid, 'SIGKILL'); } catch {} }`]);
}

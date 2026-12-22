// Shared helpers for the first Check tests (ticket #56): a stack that also runs the fake shop,
// the local queue read directly, and the worker stopped and started.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand, SQSClient, SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { TEST_MODE, assertStatus, request, signIn } from './auth-helpers.mjs';
import {
  composeOk, down, inspect, path, sleep, sql, waitFor, waitForHealth, withSettings,
} from './helpers.mjs';

export const FAKE_SHOP_FILE = path('tests', 'compose.fake-shop.yaml');
const SHOP_CONTROL = 'http://127.0.0.1:8081';
export const SHOP = 'http://fake-shop:8080';
export const QUEUE_NAME = 'first-check';

// The files of every Compose command that must know about the fake shop.
export const withShop = (files = [path('compose.yaml')]) => [...files, FAKE_SHOP_FILE];

// A fresh stack from an empty database, with test mode on for the API and the fake shop added.
export async function startFirstCheckStack() {
  await down();
  await withSettings('api', TEST_MODE, (files) => composeOk(['up', '--build', '-d'], { files: withShop(files) }));
  await waitForHealth(200);
  await waitFor('the fake shop to answer', async () => {
    try {
      return (await fetch(`${SHOP_CONTROL}/_control/requests/x`, { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      return false;
    }
  }, 60_000);
}

// Recreates one service with changed settings, then restores it with `restore` afterwards.
export async function withServiceSettings(service, settings, body) {
  await withSettings(service, settings, async (files) => {
    // The replacement starts within a second, so wait out the old check worker's long poll first.
    if (service === 'check-worker') {
      await composeOk(['stop', service], { files: withShop() });
      await sleep(PLAIN_POLL_LEFTOVER);
    }
    await composeOk(['up', '-d', '--no-deps', '--force-recreate', service], { files: withShop(files) });
    await body();
  });
}

export const startWorker = () => composeOk(['start', 'worker'], { files: withShop() });

// A long poll lasts at most 20 seconds. One that a stopped worker left open on the queue would
// still take the next job and let it vanish for the visibility timeout (2 minutes).
export const LONG_POLL_LEFTOVER = 21_000;
// The same for the check worker, whose long poll of the plain-check queue lasts at most 5 seconds.
export const PLAIN_POLL_LEFTOVER = 6_000;

// Runs `body` while the worker is stopped, so that jobs wait on the queue.
export async function withWorkerStopped(body) {
  // A job still being handled would be taken from the queue by the stop.
  await waitForQueueEmpty();
  await composeOk(['stop', 'worker'], { files: withShop() });
  await sleep(LONG_POLL_LEFTOVER);
  try {
    return await body();
  } finally {
    await startWorker();
  }
}

// The fake shop ------------------------------------------------------------------------------

// Sets a page on the fake shop under a new path. Returns its path and the address of the Watch.
export async function setPage(html, options = {}) {
  const pagePath = options.path ?? `page-${randomUUID()}`;
  const { path: ignored, ...page } = options;
  const response = await fetch(`${SHOP_CONTROL}/_control/pages/${pagePath}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: html, ...page }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 204, 'the fake shop refused the page');
  return { path: pagePath, address: `${SHOP}/${pagePath}` };
}

export async function shopRequests(pagePath) {
  const response = await fetch(`${SHOP_CONTROL}/_control/requests/${pagePath}`, { signal: AbortSignal.timeout(10_000) });
  return response.json();
}

export const html = (body) => `<!doctype html><html><head><title>Shop</title></head><body>${body}</body></html>`;

// Watches --------------------------------------------------------------------------------------

const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });

export async function createWatchOn(session, address, selector = '#t') {
  const response = await request('POST', '/watches', {
    body: { pageAddress: address, selector, alternativeSelectors: [] },
    headers: bearer(session),
  });
  assertStatus(response, 201, 'create watch');
  return response.body.id;
}

export const getWatch = (session, id) => request('GET', `/watches/${id}`, { headers: bearer(session) });

// Polls Get Watch every 2 seconds, for up to 60, until the Watch has a value.
export async function waitForValue(session, id, timeout = 60_000) {
  let last;
  await waitFor(`Watch ${id} to show a value`, async () => {
    last = await getWatch(session, id);
    assertStatus(last, 200, 'get watch');
    if (last.body.observedValue !== null) return true;
    await sleep(1500);
    return false;
  }, timeout);
  return last.body;
}

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
// A Watch's row, with two fields its page-check job holds as if they were columns of the Watch:
// next_due_at, the time of its planned execution, and failure_count, its Failures in a row (see
// failureCount in failure-helpers.mjs).
// The Failures in a row of a job (SQL, with `job` the SQL of its ID): from its execution with the
// latest activity, leaving out planned and skipped ones. One being retried, sent or run has failed
// one attempt less than its attempt, one that failed for good as many, one that succeeded none.
export const failuresOfJob = (job) => `coalesce((select case e.status when 'failed' then e.attempt
      when 'succeeded' then 0 else e.attempt - 1 end
    from job_executions e where e.job_id = ${job} and e.status not in ('pending', 'skipped')
    order by coalesce(e.finished_at, e.started_at, e.queued_at, e.created_at) desc limit 1), 0)`;

// A Watch's row, with two fields its page-check job holds as if they were columns of the Watch:
// next_due_at, the time of its planned execution, and failure_count, its Failures in a row.
export const watchView = (where) => `select w.*,
    (select e.scheduled_at from jobs j join job_executions e on e.job_id = j.id
     where j.task_id = 'page-check' and j.params @> jsonb_build_object('watchId', w.id::text)
       and e.status in ('pending', 'retrying') order by e.scheduled_at limit 1) as next_due_at,
    ${failuresOfJob(`(select j.id from jobs j where j.task_id = 'page-check'
      and j.params @> jsonb_build_object('watchId', w.id::text))`)} as failure_count
  from watches w where ${where}`;

export async function watchRow(id) {
  // On an older schema, left by a test that reverts migrations, the row has these columns itself.
  const withJobs = (await sql(`select to_regclass('public.jobs') is not null`))[0] === 't';
  const where = `id = ${literal(id)}`;
  const [row] = await sql(`select row_to_json(v) from (${withJobs ? watchView(where) : `select * from watches where ${where}`}) v`);
  return row === undefined ? undefined : JSON.parse(row);
}

// The queue ------------------------------------------------------------------------------------

const client = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  // Queue URLs carry a public host name: keep calling the local address.
  useQueueUrlAsEndpoint: false,
  maxAttempts: 1,
});
export const closeQueueClient = () => client.destroy();
const send = (command) => client.send(command, { abortSignal: AbortSignal.timeout(20_000) });

export const queueUrl = async () => (await send(new GetQueueUrlCommand({ QueueName: QUEUE_NAME }))).QueueUrl;

export async function queueCounts() {
  const { Attributes } = await send(new GetQueueAttributesCommand({
    QueueUrl: await queueUrl(),
    AttributeNames: [
      'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed',
    ],
  }));
  return {
    waiting: Number(Attributes.ApproximateNumberOfMessages),
    inFlight: Number(Attributes.ApproximateNumberOfMessagesNotVisible),
    delayed: Number(Attributes.ApproximateNumberOfMessagesDelayed),
  };
}
const total = ({ waiting, inFlight, delayed }) => waiting + inFlight + delayed;

// Waits until the queue holds no job, waiting or being handled, twice in a row.
export async function waitForQueueEmpty(timeout = 90_000) {
  let empty = 0;
  await waitFor('the first-check queue to be empty', async () => {
    empty = total(await queueCounts()) === 0 ? empty + 1 : 0;
    if (empty < 2) await sleep(1000);
    return empty >= 2;
  }, timeout);
}

export async function queueAttributes() {
  const { Attributes } = await send(new GetQueueAttributesCommand({ QueueUrl: await queueUrl(), AttributeNames: ['All'] }));
  return Attributes;
}

// The bodies of the jobs on the queue, read without taking them. One receive only, because every
// receive counts as a delivery, and a later ticket gives the queue a limit of deliveries.
export async function peekJobBodies() {
  const { Messages = [] } = await send(new ReceiveMessageCommand({
    QueueUrl: await queueUrl(), MaxNumberOfMessages: 10, VisibilityTimeout: 0, WaitTimeSeconds: 1,
  }));
  return Messages.map((message) => message.Body);
}

// Sends the message of a new first-check execution of the Watch, as Create Watch does, and returns it. For a Watch
// that does not exist, the message of an execution that does not exist.
export async function sendJob(watchId) {
  const [made] = await sql(`with j as (
      insert into jobs (task_id, user_id, params, queue)
      select 'first-check', user_id, jsonb_build_object('watchId', id), 'first-check' from watches where id = ${literal(watchId)}
      returning id, user_id),
    e as (
      insert into job_executions (job_id, user_id, scheduled_at, status, queued_at)
      select id, user_id, now(), 'queued', now() from j returning id)
    select id from e`);
  return sendFirstCheckMessage({ executionId: made ?? randomUUID(), attempt: 1 });
}

// Sends any message, valid or not, to the first-check queue, and returns it.
export async function sendFirstCheckMessage(message) {
  await send(new SendMessageCommand({ QueueUrl: await queueUrl(), MessageBody: JSON.stringify(message) }));
  return message;
}

// Signs in a new User of test mode.
export const newSession = () => signIn();

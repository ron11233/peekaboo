// Shared helpers for the scheduler tests (ticket #12): the plain-check queue read directly, the
// scheduler run on demand, and Watches put into any state with SQL.
import assert from 'node:assert/strict';
import {
  DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand, SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { newSession, withShop } from './first-check-helpers.mjs';
import { compose, composeArgs, composeOk, run, sleep, sql, waitFor } from './helpers.mjs';

export const PLAIN_QUEUE = 'plain-check';

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
export const idOf = (id) => `id = ${literal(id)}`;

// The queue ------------------------------------------------------------------------------------

const client = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  // Queue URLs carry a public host name: keep calling the local address.
  useQueueUrlAsEndpoint: false,
  maxAttempts: 1,
});
export const closeSchedulerQueueClient = () => client.destroy();
const send = (command) => client.send(command, { abortSignal: AbortSignal.timeout(20_000) });

export const plainQueueUrl = async () => (await send(new GetQueueUrlCommand({ QueueName: PLAIN_QUEUE }))).QueueUrl;

export async function plainQueueAttributes() {
  const { Attributes } = await send(new GetQueueAttributesCommand({ QueueUrl: await plainQueueUrl(), AttributeNames: ['All'] }));
  return Attributes;
}

export async function plainQueueCounts() {
  const attributes = await plainQueueAttributes();
  return {
    waiting: Number(attributes.ApproximateNumberOfMessages),
    inFlight: Number(attributes.ApproximateNumberOfMessagesNotVisible),
    delayed: Number(attributes.ApproximateNumberOfMessagesDelayed),
  };
}
const total = ({ waiting, inFlight, delayed }) => waiting + inFlight + delayed;

// Waits until the queue holds no job, waiting or being handled, twice in a row.
export async function waitForPlainQueueEmpty(timeout = 90_000) {
  let empty = 0;
  await waitFor('the plain-check queue to be empty', async () => {
    empty = total(await plainQueueCounts()) === 0 ? empty + 1 : 0;
    if (empty < 2) await sleep(1000);
    return empty >= 2;
  }, timeout);
}

// Takes every job off the queue, in the order the queue gives them, and deletes them.
// Only for tests that run while the check worker is stopped.
export async function takeJobs() {
  const url = await plainQueueUrl();
  const bodies = [];
  for (let empty = 0; empty < 2;) {
    const { Messages = [] } = await send(new ReceiveMessageCommand({
      QueueUrl: url, MaxNumberOfMessages: 10, VisibilityTimeout: 120, WaitTimeSeconds: 1,
    }));
    empty = Messages.length === 0 ? empty + 1 : 0;
    for (const message of Messages) {
      bodies.push(message.Body);
      await send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: message.ReceiptHandle }));
    }
  }
  return bodies;
}

export async function sendPlainJob(job) {
  const body = typeof job === 'string' ? job : JSON.stringify(job);
  await send(new SendMessageCommand({ QueueUrl: await plainQueueUrl(), MessageBody: body }));
}

// Running the scheduler -----------------------------------------------------------------------

// One run, in a new container of the scheduler service (the test controls of the spec).
export const runScheduler = (files = withShop()) =>
  compose(['run', '--rm', 'scheduler', 'npm', 'run', 'scheduler:once'], { files, timeout: 120_000 });
export const runSchedulerOk = (files = withShop()) =>
  composeOk(['run', '--rm', 'scheduler', 'npm', 'run', 'scheduler:once'], { files, timeout: 120_000 });

// Makes the scheduler record look as if no minute was ever claimed.
export const clearSchedulerRecord = () => sql(`update scheduler_runs set last_minute = timestamptz '2000-01-01'`);

export const dbMinute = async () => (await sql(`select date_trunc('minute', now())::text`))[0];

// Watches ------------------------------------------------------------------------------------------

let userId;
export async function theUser() {
  if (!userId) {
    await newSession();
    [userId] = await sql('select id from users order by created_at limit 1');
  }
  return userId;
}

// An SQL expression for a due time, for example `ago('5 minutes', 123456)`. It has whole seconds plus
// the microseconds given, so that a test can see that none are lost.
export const ago = (interval, microseconds = 0) =>
  `date_trunc('second', now()) - interval '${interval}' + interval '${microseconds} microseconds'`;

// Inserts a Watch and returns its ID. `due` is an SQL expression or null.
export async function insertWatch({
  status = 'active', address = 'http://fake-shop:8080/none', selector = '#t', baseline = 'base',
  observed = baseline, due = ago('5 minutes', 123456),
} = {}) {
  const [id] = await sql(`with i as (
    insert into watches (user_id, page_address, selector, alternative_selectors, status, observed_value, baseline,
      confirmed_at, next_due_at)
    values (${literal(await theUser())}, ${literal(address)}, ${literal(selector)}, '{}', ${literal(status)},
      ${observed === null ? 'null' : literal(observed)}, ${baseline === null ? 'null' : literal(baseline)},
      ${status === 'pending' ? 'null' : `now() - interval '1 day'`}, ${due ?? 'null'})
    returning id) select id from i`);
  return id;
}

// 25 Active Watches due at different times, oldest first. Returns their IDs in that order.
export async function insertDueSeries(count) {
  return sql(`with i as (
    insert into watches (user_id, page_address, selector, alternative_selectors, status, observed_value, baseline,
      confirmed_at, next_due_at)
    select ${literal(await theUser())}, 'http://fake-shop:8080/series-' || n, '#t', '{}', 'active', 'base', 'base',
      now() - interval '1 day', now() - interval '2 hours' + n * interval '1 minute'
    from generate_series(0, ${count - 1}) n returning id, next_due_at)
    select id from i order by next_due_at`);
}

// The due time as text with microseconds, as a job carries it.
export const dueText = async (id) => (await sql(`select to_json(next_due_at) #>> '{}' from watches where ${idOf(id)}`))[0];

// Whether two times given as text are the same instant, to the microsecond.
export async function sameInstant(first, second) {
  for (const value of [first, second]) assert.match(value, /^[0-9T:.+\-Z ]+$/, `not a time: ${value}`);
  return (await sql(`select '${first}'::timestamptz = '${second}'::timestamptz`))[0] === 't';
}

// A clean slate for a test: no Watches (and so no Checks), no claimed minute.
export async function resetState() {
  await sql('delete from watches');
  await clearSchedulerRecord();
}

// Checks --------------------------------------------------------------------------------------------

export async function checksOf(watchId) {
  const rows = await sql(`select row_to_json(c) from checks c where watch_id = ${literal(watchId)} order by due_at`);
  return rows.map((row) => JSON.parse(row));
}

export const checkCount = async () => Number((await sql('select count(*) from checks'))[0]);

// Runs `attempt` until it did not straddle a calendar minute of the database, because a run in a
// new minute is allowed to proceed and would change what the test sees.
export async function withinOneMinute(attempt) {
  for (let tries = 0; tries < 4; tries += 1) {
    const before = await dbMinute();
    const result = await attempt();
    if ((await dbMinute()) === before) return result;
  }
  assert.fail('the test kept crossing a minute boundary');
}

// A long-lived transaction that locks one Watch row for `seconds`. Resolves when it has ended.
export async function lockWatch(id, seconds) {
  const marker = `pg_sleep(${seconds})`;
  const statement = `begin; select 1 from watches where ${idOf(id)} for update; select ${marker}; commit;`;
  const finished = run('docker', composeArgs([
    'exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"', 'sh', statement,
  ]), { timeout: 120_000 });
  await waitFor('the lock to be held', async () =>
    Number((await sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${marker}%' and pid <> pg_backend_pid()`))[0]) > 0, 30_000);
  return { finished };
}

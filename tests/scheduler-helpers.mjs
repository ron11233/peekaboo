// Shared helpers for the scheduler tests (ticket #12): the plain-check queue read directly, the
// scheduler run on demand, and Watches put into any state with SQL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand, PurgeQueueCommand, ReceiveMessageCommand, SQSClient,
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

// Empties the queue, delayed jobs too.
export const purgePlainQueue = async () => send(new PurgeQueueCommand({ QueueUrl: await plainQueueUrl() }));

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

// Inserts a Watch and returns its ID. `due` is an SQL expression or null. An Active Watch with a due
// time gets its page-check job, as Confirm makes it, with its planned execution due then, on the
// queue of its reading method (`method`, null for none). Tests that revert migrations call it on an
// older schema too: there, without the job tables, the due time is the Watch's next_due_at, and the
// method and website are set only when given.
export async function insertWatch({
  status = 'active', address = 'http://fake-shop:8080/none', selector = '#t', baseline = 'base',
  observed = baseline, due = ago('5 minutes', 123456), method = null, website = null,
} = {}) {
  const withJobs = (await sql(`select to_regclass('public.jobs') is not null`))[0] === 't';
  const columns = {
    user_id: literal(await theUser()), page_address: literal(address), selector: literal(selector),
    alternative_selectors: `'{}'`, status: literal(status),
    observed_value: observed === null ? 'null' : literal(observed),
    baseline: baseline === null ? 'null' : literal(baseline),
    confirmed_at: status === 'pending' ? 'null' : `now() - interval '1 day'`,
  };
  if (method !== null) columns.reading_method = literal(method);
  if (website !== null) columns.website = literal(website);
  if (!withJobs) columns.next_due_at = due ?? 'null';
  const [id] = await sql(`with i as (
    insert into watches (${Object.keys(columns).join(', ')}) values (${Object.values(columns).join(', ')})
    returning id) select id from i`);
  if (withJobs && status === 'active' && due !== null) {
    const job = await createJobOf(id);
    await sql(`insert into job_executions (job_id, user_id, scheduled_at)
      select id, user_id, ${due} from jobs where id = ${literal(job)}`);
  }
  return id;
}

// 25 Active Watches due at different times, oldest first. Returns their IDs in that order.
export async function insertDueSeries(count) {
  const ids = await sql(`with i as (
    insert into watches (user_id, page_address, selector, alternative_selectors, status, observed_value, baseline,
      confirmed_at)
    select ${literal(await theUser())}, 'http://fake-shop:8080/series-' || n, '#t', '{}', 'active', 'base', 'base',
      now() - interval '1 day'
    from generate_series(0, ${count - 1}) n returning id, page_address)
    select id from i order by (substring(page_address from 'series-(\\d+)'))::int`);
  await sql(`with j as (
      insert into jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key)
      select 'page-check', user_id, jsonb_build_object('watchId', id), 15, 'plain-check', page_address
      from watches where id = any(array[${ids.map(literal).join(',')}]::uuid[])
      returning id, user_id, rate_limit_key)
    insert into job_executions (job_id, user_id, scheduled_at)
    select id, user_id, now() - interval '2 hours' + (substring(rate_limit_key from 'series-(\\d+)'))::int * interval '1 minute'
    from j`);
  return ids;
}

// Jobs and executions -------------------------------------------------------------------------------

// SQL for the ID of the Watch's page-check job.
export const jobIdOf = (id) =>
  `(select id from jobs where task_id = 'page-check' and params @> jsonb_build_object('watchId', ${literal(id)}::text))`;

// The page-check job of a Watch, made as Confirm makes it if it has none, on the queue of its
// reading method. Undefined if the Watch is gone.
export async function createJobOf(id) {
  const [existing] = await sql(`select ${jobIdOf(id)}`);
  if (existing) return existing;
  const [made] = await sql(`with i as (
    insert into jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key)
    select 'page-check', user_id, jsonb_build_object('watchId', id), 15,
      case reading_method when 'browser' then 'browser-check' else 'plain-check' end, coalesce(website, page_address)
    from watches where ${idOf(id)} returning id) select id from i`);
  return made;
}

// SQL for the Watch's planned execution: pending or retrying, the earliest if several.
export const plannedOf = (id) =>
  `(select e.id from job_executions e where e.job_id = ${jobIdOf(id)} and e.status in ('pending', 'retrying')
    order by e.scheduled_at limit 1)`;

// The ID of the Watch's planned execution, which the scheduler's log names, or undefined.
export const plannedIdOf = async (id) => (await sql(`select ${plannedOf(id)}`))[0] || undefined;

// The message of an execution of the Watch's page-check job, made ready to be sent as the scheduler
// would: the planned execution, or a new one if there is none. `due` (SQL) moves it to that time;
// without it the planned one keeps its time and a new one is due now (clock time). For a Watch that
// is gone, a message of an execution that does not exist.
export async function executionFor(id, due) {
  const job = await createJobOf(id);
  if (!job) return { executionId: randomUUID(), attempt: 1 };
  const [planned] = await sql(`select ${plannedOf(id)}`);
  const [row] = planned
    ? await sql(`update job_executions set status = 'queued', queued_at = now()${due ? `, scheduled_at = ${due}` : ''}
        where id = ${literal(planned)} returning json_build_object('executionId', id, 'attempt', attempt)`)
    : await sql(`insert into job_executions (job_id, user_id, scheduled_at, status, queued_at)
        select id, user_id, ${due ?? 'clock_timestamp()'}, 'queued', now() from jobs where id = ${literal(job)}
        returning json_build_object('executionId', id, 'attempt', attempt)`);
  return JSON.parse(row);
}

// Gives the Watch a planned execution due at `due` (SQL), making its page-check job if it has none.
export async function setDue(id, due) {
  const job = await createJobOf(id);
  const [planned] = await sql(`select ${plannedOf(id)}`);
  if (planned) await sql(`update job_executions set scheduled_at = ${due} where id = ${literal(planned)}`);
  else await sql(`insert into job_executions (job_id, user_id, scheduled_at) select id, user_id, ${due} from jobs where id = ${literal(job)}`);
}

// The Watch whose execution a message names, or undefined.
export const watchOfMessage = async ({ executionId }) =>
  (await sql(`select j.params ->> 'watchId' from job_executions e join jobs j on j.id = e.job_id
    where e.id = ${literal(executionId)}`))[0];

// Whether two times given as text are the same instant, to the microsecond.
export async function sameInstant(first, second) {
  for (const value of [first, second]) assert.match(value, /^[0-9T:.+\-Z ]+$/, `not a time: ${value}`);
  return (await sql(`select '${first}'::timestamptz = '${second}'::timestamptz`))[0] === 't';
}

// The same execution's next step: a second look.
export const nextStepOf = (message) => ({ ...message, step: (message.step ?? 1) + 1 });

// The executions of the Watch's page-check job, oldest first.
export async function executionsOf(id) {
  const rows = await sql(`select row_to_json(e) from job_executions e where e.job_id = ${jobIdOf(id)} order by scheduled_at`);
  return rows.map((row) => JSON.parse(row));
}

// The due time of the execution as text with microseconds, as the worker records it in a Check.
export const executionDue = async (executionId) =>
  (await sql(`select to_json(scheduled_at) #>> '{}' from job_executions where id = ${literal(executionId)}`))[0];

// The due time of the Watch's planned execution as text with microseconds, or undefined.
export const dueText = async (id) => (await sql(`select to_json(scheduled_at) #>> '{}' from job_executions where id = ${plannedOf(id)}`))[0];

// A clean slate for a test: no Watches (and so no Checks), no jobs, no claimed minute.
export async function resetState() {
  // On an older schema, left by a test that reverts migrations, there are no jobs.
  await sql(`do $$ begin if to_regclass('public.jobs') is not null then delete from jobs; end if; end $$`);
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

// A long-lived transaction that locks one row for `seconds`: of the Watch, or with `execution`, of
// its planned execution, which is what the scheduler locks. Resolves when it has ended.
export async function lockWatch(id, seconds, { execution = false } = {}) {
  const marker = `pg_sleep(${seconds})`;
  const row = execution ? `job_executions where id = ${plannedOf(id)}` : `watches where ${idOf(id)}`;
  const statement = `begin; select 1 from ${row} for update; select ${marker}; commit;`;
  const finished = run('docker', composeArgs([
    'exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"', 'sh', statement,
  ]), { timeout: 120_000 });
  await waitFor('the lock to be held', async () =>
    Number((await sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${marker}%' and pid <> pg_backend_pid()`))[0]) > 0, 30_000);
  return { finished };
}

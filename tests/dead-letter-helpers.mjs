// Shared helpers for the tests of our own errors (ticket #18): the job queues and their dead-letter
// queues read directly, a shorter wait before a job comes back, and a database that refuses a save.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  GetQueueAttributesCommand, GetQueueUrlCommand, PurgeQueueCommand, ReceiveMessageCommand, SQSClient,
  SetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import { LONG_POLL_LEFTOVER, PLAIN_POLL_LEFTOVER } from './first-check-helpers.mjs';
import { sleep, sql, trySql, waitFor } from './helpers.mjs';

export const FIRST = 'first-check';
export const PLAIN = 'plain-check';
export const deadOf = (queue) => `${queue}-dead`;
// 4 tries: the first delivery and 3 redeliveries.
export const TRIES = 4;
// The wait before a job comes back, in place of the 2 minutes of the real queues.
export const SHORT_WAIT_SECONDS = 5;
// A long poll that was open when the wait changed may still use the old one.
const OPEN_POLL = { [FIRST]: LONG_POLL_LEFTOVER, [PLAIN]: PLAIN_POLL_LEFTOVER };

const client = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  // Queue URLs carry a public host name: keep calling the local address.
  useQueueUrlAsEndpoint: false,
  maxAttempts: 1,
});
export const closeDeadLetterClient = () => client.destroy();
const send = (command) => client.send(command, { abortSignal: AbortSignal.timeout(20_000) });

export async function urlOf(queue) {
  try {
    return (await send(new GetQueueUrlCommand({ QueueName: queue }))).QueueUrl;
  } catch (error) {
    return assert.fail(`the queue ${queue} cannot be found: ${error.name}: ${error.message}`);
  }
}

export async function attributesOf(queue) {
  const { Attributes } = await send(new GetQueueAttributesCommand({
    QueueUrl: await urlOf(queue), AttributeNames: ['All'],
  }));
  return Attributes;
}

// Jobs on the queue: waiting, being handled and delayed.
export async function jobCount(queue) {
  const attributes = await attributesOf(queue);
  return ['', 'NotVisible', 'Delayed'].reduce(
    (sum, kind) => sum + Number(attributes[`ApproximateNumberOfMessages${kind}`]), 0);
}

// The jobs of a dead-letter queue, read without taking them.
export async function deadJobs(queue) {
  const { Messages = [] } = await send(new ReceiveMessageCommand({
    QueueUrl: await urlOf(deadOf(queue)), MaxNumberOfMessages: 10, VisibilityTimeout: 0, WaitTimeSeconds: 1,
  }));
  return Messages.map((message) => JSON.parse(message.Body));
}

export const assertNothingDead = async (queue) =>
  assert.equal(await jobCount(deadOf(queue)), 0, `a job was dead-lettered to ${deadOf(queue)}`);

// Waits until the one job of the test has moved from the queue to its dead-letter queue.
export async function waitForDeadLetter(queue, timeout = 150_000) {
  await waitFor(`a job in ${deadOf(queue)}`, async () => (await jobCount(deadOf(queue))) > 0, timeout);
  assert.equal(await jobCount(deadOf(queue)), 1, `${deadOf(queue)} holds more than the one job`);
  assert.equal(await jobCount(queue), 0, `the job is still on ${queue}`);
}

// Takes one job and does not delete it, as a worker that dies while holding it would.
export async function takeAndAbandon(queue) {
  const { Messages = [] } = await send(new ReceiveMessageCommand({
    QueueUrl: await urlOf(queue), MaxNumberOfMessages: 1, WaitTimeSeconds: 5,
  }));
  assert.equal(Messages.length, 1, `no job to take on ${queue}`);
}

const purge = async (queue) => send(new PurgeQueueCommand({ QueueUrl: await urlOf(queue) }));
const setWait = async (queue, seconds) => send(new SetQueueAttributesCommand({
  QueueUrl: await urlOf(queue), Attributes: { VisibilityTimeout: String(seconds) },
}));

// Runs `body` with empty queues and a short wait before a job comes back, then restores the wait.
// Fails at once, before anything is changed, when there is no dead-letter queue.
export async function withShortWait(queue, body, seconds = SHORT_WAIT_SECONDS) {
  await urlOf(deadOf(queue));
  const { VisibilityTimeout: usual } = await attributesOf(queue);
  await purge(queue);
  await purge(deadOf(queue));
  await setWait(queue, seconds);
  try {
    await sleep(OPEN_POLL[queue]);
    return await body();
  } finally {
    await purge(queue);
    await purge(deadOf(queue));
    await setWait(queue, usual);
  }
}

// An error of our own: the database refuses to `insert` into or `update` `table` where `when` holds
// (SQL on `old` and `new`). With `times`, only that often, and then it saves. `body` gets a function
// that says how often a save was tried.
export async function withRefusedSave({ table, event, when, times }, body) {
  const name = `zz_own_${randomUUID().replaceAll('-', '')}`;
  // A sequence keeps its count when the transaction is rolled back.
  await sql(`create sequence ${name}_tries;
    create function ${name}() returns trigger language plpgsql as $$ begin
      if nextval('${name}_tries') <= ${times ?? 1_000_000} then raise exception 'zz our own error'; end if;
      return new; end $$;
    create trigger ${name} before ${event} on ${table} for each row when (${when}) execute function ${name}()`);
  const tried = async () => Number((await sql(
    `select case when is_called then last_value else 0 end from ${name}_tries`))[0]);
  try {
    return await body(tried);
  } finally {
    await trySql(`drop trigger if exists ${name} on ${table}; drop function if exists ${name}();
      drop sequence if exists ${name}_tries`);
  }
}

// Pages that cannot be read although nothing is wrong on our side, with the reason of each.
export const PAGE_PROBLEMS = [
  { name: 'a page that is gone', options: { status: 404 }, reason: 'page_gone' },
  { name: 'a refused connection', address: 'http://fake-shop:8081/page', reason: 'unreachable' },
  // The body is not what the header says, so the download breaks.
  { name: 'a broken download', options: { headers: { 'content-encoding': 'gzip' } }, reason: 'unreachable' },
];

// An address that a request cannot even be made from. The API refuses it, so only SQL can store it.
export const NOT_AN_ADDRESS = 'not a web address';

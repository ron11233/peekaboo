// The local queues for jobs that our own errors set aside (ticket #18).
//
// R8  both job queues keep the 2 minute wait and move a job after 4 deliveries to a dead-letter
//     queue of their own, which keeps it 14 days; this is so again after LocalStack restarts
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { FIRST, PLAIN, TRIES, attributesOf, closeDeadLetterClient, deadOf } from './dead-letter-helpers.mjs';
import { cleanup, composeOk, inspect, up, waitFor } from './helpers.mjs';

const FOURTEEN_DAYS = 14 * 24 * 60 * 60;

let stack;
const started = () => (stack ??= up());
after(async () => {
  closeDeadLetterClient();
  await cleanup();
});

async function assertSetUp(queue) {
  const dead = await attributesOf(deadOf(queue));
  assert.equal(Number(dead.MessageRetentionPeriod), FOURTEEN_DAYS, `${deadOf(queue)} does not keep jobs 14 days`);
  const attributes = await attributesOf(queue);
  assert.equal(attributes.VisibilityTimeout, '120', `${queue} lost its 2 minute wait`);
  assert.ok(attributes.RedrivePolicy, `${queue} has no redrive policy`);
  const policy = JSON.parse(attributes.RedrivePolicy);
  assert.equal(Number(policy.maxReceiveCount), TRIES, `${queue} does not allow ${TRIES} deliveries`);
  assert.equal(policy.deadLetterTargetArn, dead.QueueArn, `${queue} does not move jobs to ${deadOf(queue)}`);
}

for (const queue of [FIRST, PLAIN]) {
  test(`[R8] ${queue} keeps the 2 minute wait and moves a job to ${deadOf(queue)} after 4 deliveries`, async () => {
    await started();
    await assertSetUp(queue);
  });
}

test('[R8] the dead-letter queues and the limits are there again after LocalStack restarts', async () => {
  await started();
  await composeOk(['restart', 'localstack']);
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  await assertSetUp(FIRST);
  await assertSetUp(PLAIN);
});

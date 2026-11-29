// The whole-backend seam of ticket #5: the running API, PostgreSQL and a local queue,
// all called from outside the containers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, test } from 'node:test';
import {
  cleanup, composeConfig, composeOk, health, inspect, path, read, readJson, runOk, up, waitFor,
} from './helpers.mjs';

const QUEUE_ENDPOINT = 'http://127.0.0.1:4566';
const TOKEN = 'LOCALSTACK_AUTH_TOKEN';

let stack;
const started = () => (stack ??= up());
after(cleanup);

// Runs `body` with a client of the local queue. Every call gives up quickly.
async function withQueueClient(body) {
  const sqs = await import('@aws-sdk/client-sqs');
  const client = new sqs.SQSClient({
    endpoint: QUEUE_ENDPOINT,
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    // Queue URLs carry a public host name: keep calling the local address.
    useQueueUrlAsEndpoint: false,
    maxAttempts: 1,
  });
  const send = (command, input) =>
    client.send(new sqs[command](input), { abortSignal: AbortSignal.timeout(15_000) });
  try {
    return await body(send);
  } finally {
    client.destroy();
  }
}

// Runs `body` with a new queue of the test's own, and deletes it afterwards.
async function withQueue(send, body) {
  const name = `test-${randomUUID()}`;
  const { QueueUrl } = await send('CreateQueueCommand', { QueueName: name });
  try {
    return await body({ name, url: QueueUrl });
  } finally {
    // The queue may be gone already, and cleaning up must not hide the real result.
    await send('DeleteQueueCommand', { QueueUrl }).catch(() => {});
  }
}

async function receive(send, url) {
  const { Messages = [] } = await send('ReceiveMessageCommand', { QueueUrl: url, WaitTimeSeconds: 5 });
  return Messages;
}

const roundTrip = () =>
  withQueueClient((send) =>
    withQueue(send, async ({ url }) => {
      const body = `message-${randomUUID()}`;
      await send('SendMessageCommand', { QueueUrl: url, MessageBody: body });
      const messages = await receive(send, url);
      assert.deepEqual(messages.map((message) => message.Body), [body]);
    }),
  );

async function queueHealth() {
  try {
    const response = await fetch(`${QUEUE_ENDPOINT}/_localstack/health`, {
      signal: AbortSignal.timeout(5000),
    });
    return await response.json();
  } catch {
    return null;
  }
}

const sqsReady = (state) => ['available', 'running'].includes(state?.services?.sqs);
const waitForQueue = () => waitFor('the local queue to answer', async () => sqsReady(await queueHealth()));

test('[R1][R4] with PostgreSQL and the local queue running, GET /health returns 200', async () => {
  await started();
  const [db, localstack, api] = await Promise.all(['db', 'localstack', 'api'].map(inspect));
  assert.equal(db.State.Health.Status, 'healthy');
  assert.equal(localstack.State.Health.Status, 'healthy');
  assert.equal(api.State.Status, 'running');
  const response = await health();
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.status, 'ok');
  assert.equal(response.body.details.database.status, 'up');
});

test('[R2][R16] a message sent through the local queue is read back unchanged', async () => {
  await started();
  await roundTrip();
});

test('[R17] a queue made by a test can be deleted again', async () => {
  await started();
  await withQueueClient(async (send) => {
    const name = await withQueue(send, async (queue) => {
      const found = await send('GetQueueUrlCommand', { QueueName: queue.name });
      assert.equal(found.QueueUrl, queue.url);
      return queue.name;
    });
    await assert.rejects(send('GetQueueUrlCommand', { QueueName: name }), { name: 'QueueDoesNotExist' });
  });
});

test('[R3] the queue round trip fails while LocalStack is down, and works again afterwards', async () => {
  await started();
  await composeOk(['stop', 'localstack']);
  try {
    await assert.rejects(roundTrip(), /ECONNREFUSED|ECONNRESET|socket|abort|timeout/i);
  } finally {
    await composeOk(['start', 'localstack']);
  }
  await waitForQueue();
  await roundTrip();
});

test('[R15] queue messages are not kept when LocalStack restarts', async () => {
  await started();
  await withQueueClient((send) =>
    withQueue(send, async ({ name, url }) => {
      await send('SendMessageCommand', { QueueUrl: url, MessageBody: 'do-not-keep' });
      await composeOk(['restart', 'localstack']);
      await waitForQueue();
      await assert.rejects(send('GetQueueUrlCommand', { QueueName: name }), { name: 'QueueDoesNotExist' });
      // A queue of the same name starts empty.
      const again = await send('CreateQueueCommand', { QueueName: name });
      assert.deepEqual(await receive(send, again.QueueUrl), []);
    }),
  );
});

test('[R10] LocalStack runs a pinned version, with SQS and without DynamoDB', async () => {
  await started();
  const container = await inspect('localstack');
  assert.match(container.Config.Image, /^localstack\/localstack:\d{4}\.\d+\.\d+$/);
  const state = await queueHealth();
  assert.ok(sqsReady(state), 'SQS is not available');
  assert.equal(state.services.dynamodb, 'disabled');
});

const canConnect = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2000 });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
    socket.on('timeout', () => done(false));
  });

test('[R10] port 4566 answers on localhost but not on the network address', async () => {
  await started();
  assert.ok(await canConnect('127.0.0.1', 4566), 'port 4566 is closed on localhost');
  const external = Object.values(networkInterfaces())
    .flat()
    .filter((address) => address.family === 'IPv4' && !address.internal);
  for (const { address } of external) {
    assert.ok(!(await canConnect(address, 4566)), `port 4566 is open on ${address}`);
  }
});

test('[R11] the API waits for LocalStack to be healthy', async () => {
  const { services } = await composeConfig();
  assert.equal(services.api.depends_on?.localstack?.condition, 'service_healthy');
});

// The assertions below must never print the token, or anything that may contain it.
function token() {
  const value = process.env[TOKEN];
  assert.ok(value, `${TOKEN} is not set: export it before running the tests`);
  return value;
}

test('[R14] the token goes from the shell to LocalStack, and to no other service', async () => {
  const value = token();
  const { services } = await composeConfig();
  assert.ok(services.localstack?.environment?.[TOKEN] === value, 'LocalStack does not get the token');
  for (const [name, service] of Object.entries(services)) {
    if (name === 'localstack') continue;
    assert.ok(!Object.values(service.environment ?? {}).includes(value), `service "${name}" gets the token`);
  }
});

test('[R14] the token is not written into any file of the repository', async () => {
  const value = token();
  assert.ok(read('compose.yaml').includes(`\${${TOKEN}`), `compose.yaml does not read ${TOKEN}`);
  const { stdout } = await runOk('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const files = stdout.split('\0').filter((file) => file && existsSync(path(file)) && statSync(path(file)).isFile());
  const leaks = files.filter((file) => readFileSync(path(file), 'utf8').includes(value));
  assert.deepEqual(leaks, [], 'these files contain the token');
});

test('[R14] the service logs do not show the token', async () => {
  const value = token();
  await started();
  await roundTrip();
  const { output } = await composeOk(['logs', '--no-color']);
  assert.ok(/localstack.*Ready\./i.test(output), 'the LocalStack logs are missing');
  assert.ok(!output.includes(value), 'the logs show the token');
});

test('[R16] the root lock file fixes the version of the queue client', async () => {
  assert.ok(existsSync(path('package.json')), 'there is no root package.json');
  const manifest = readJson('package.json');
  const declared = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.ok(declared['@aws-sdk/client-sqs'], '@aws-sdk/client-sqs is not a dependency');
  const locked = readJson('package-lock.json').packages['node_modules/@aws-sdk/client-sqs'];
  assert.match(locked?.version ?? '', /^3\./);
  // Fails for a lock file that Git does not track.
  await runOk('git', ['ls-files', '--error-unmatch', 'package-lock.json']);
});

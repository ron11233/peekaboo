// The one command stops, with a clear message, when the LocalStack token is missing or wrong.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import {
  ROOT, cleanEnv, cleanup, compose, composeArgs, down, health, preflight, sleep, up,
} from './helpers.mjs';

const TOKEN = 'LOCALSTACK_AUTH_TOKEN';
after(cleanup);

// Runs the documented command in the foreground until it stops by itself. Gives up as soon
// as the API answers, because then the command has not stopped the startup.
async function oneCommand(env) {
  await preflight();
  // Its own process group, because `docker` runs Compose as a child process.
  const child = spawn('docker', composeArgs(['up', '--build', '--watch', '--force-recreate']), {
    cwd: ROOT,
    env,
    detached: true,
  });
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch {
      // The command has already exited.
    }
  };
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  let closed = false;
  const exited = new Promise((resolve) =>
    child.on('close', () => {
      closed = true;
      resolve();
    }),
  );
  // A detached command does not get the Ctrl+C that stops the tests.
  const stop = () => signal('SIGKILL');
  process.once('exit', stop);
  let served = false;
  try {
    const deadline = Date.now() + 300_000;
    while (!closed && !served && Date.now() < deadline) {
      served = (await health()).status !== 0;
      await sleep(500);
    }
    return { stopped: closed, served, code: child.exitCode, output };
  } finally {
    if (!closed) signal('SIGINT');
    const forced = setTimeout(stop, 30_000);
    await exited;
    clearTimeout(forced);
    process.removeListener('exit', stop);
  }
}

// `secret` is the real token: it must never reach a test message.
async function assertStartupStops(env, secret) {
  const result = await oneCommand(env);
  const output = secret ? result.output.replaceAll(secret, '<token>') : result.output;
  const tail = output.slice(-3000);
  assert.ok(!result.served, `the API started anyway:\n${tail}`);
  assert.ok(result.stopped, `the command did not stop:\n${tail}`);
  assert.notEqual(result.code, 0, `the command reported success:\n${tail}`);
  assert.match(output, /License activation failed/i);
  assert.match(output, /LOCALSTACK_AUTH_TOKEN/);
  assert.equal((await health()).status, 0, 'something answers on port 3000');
  const running = await compose(['ps', '-q', '--status', 'running', 'api']);
  assert.equal(running.stdout.trim(), '', 'the API container is running');
  return result.output;
}

test('[R12][R11] without a token, the one command stops and says which setting is needed', async () => {
  await down();
  const env = cleanEnv();
  delete env[TOKEN];
  await assertStartupStops(env, process.env[TOKEN]);
});

test('[R13][R11][R14] with a wrong token, even after a good start, the one command stops', async () => {
  await down();
  await up();
  // Keeps whatever the good start saved.
  await down({ volumes: false });
  const wrong = 'ls-wrong-token-0000-0000-0000';
  const output = await assertStartupStops({ ...cleanEnv(), [TOKEN]: wrong }, process.env[TOKEN]);
  assert.ok(!output.includes(wrong), 'the rejected token was printed');
});

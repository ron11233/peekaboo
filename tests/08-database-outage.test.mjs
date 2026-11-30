// An API that starts while the database is unreachable serves nothing and recovers by itself.
// [F5] recovers without a file edit or manual restart, [F6] never reports healthy meanwhile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, afterEach, test } from 'node:test';
import {
  ROOT, cleanEnv, cleanup, compose, composeArgs, composeOk, health, inspect, logs, path, preflight,
  sleep, up, waitFor, waitForHealth, withSettings, withTempFile,
} from './helpers.mjs';

// Longer than the library's default connection retries. While the database container is stopped
// its name does not resolve, so the ten attempts last about 50 seconds.
const OUTAGE_MS = 75_000;

let stack;
let running = false;
const started = () => (stack ??= up().then(() => (running = true)));
after(cleanup);

// Whatever a test did, give the next one a working database and API.
afterEach(async () => {
  if (!running) return;
  await compose(['unpause', 'db']);
  await compose(['start', 'db']);
  await compose(['up', '-d', '--no-deps', '--force-recreate', 'api']);
  await waitForHealth(200).catch(() => {});
});

// Status 0: the API accepts no requests.
const assertNotServing = (response) => assert.equal(response.status, 0, response.text);

// The old API may still be serving for a moment after the change that stops it.
const waitUntilNotServing = () => waitForHealth(0, 60_000);

// No request during the outage may be served.
async function assertNotServingFor(duration) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    assertNotServing(await health());
    await sleep(1000);
  }
}

test('[F5] an API restarted during a long outage recovers by itself', async () => {
  await started();
  await composeOk(['stop', 'db']);
  await composeOk(['restart', 'api']);
  const restarted = await inspect('api');
  await sleep(OUTAGE_MS);
  await composeOk(['start', 'db']);
  await waitForHealth(200, 45_000);
  assert.equal((await inspect('api')).State.StartedAt, restarted.State.StartedAt, 'the API restarted');
});

test('[F6] an API restarted during an outage serves nothing for as long as it lasts', async () => {
  await started();
  await composeOk(['stop', 'db']);
  await composeOk(['restart', 'api']);
  await waitUntilNotServing();
  await assertNotServingFor(OUTAGE_MS);
  await composeOk(['start', 'db']);
  await waitForHealth(200, 45_000);
});

test('[F5][F6] a source edit under watch during an outage does not stop the API recovering', async () => {
  await started();
  await preflight();
  const migratedBefore = (await inspect('migrate')).State.StartedAt;
  const watch = spawn('docker', composeArgs(['up', '--build', '--watch']), {
    cwd: ROOT,
    env: cleanEnv(),
  });
  let output = '';
  watch.stdout.on('data', (chunk) => (output += chunk));
  watch.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => watch.on('close', resolve));
  const alive = () =>
    assert.equal(watch.exitCode, null, `the command stopped early:\n${output.slice(-3000)}`);
  try {
    await waitFor('Compose watch to start', async () => {
      alive();
      return /watch (enabled|started)/i.test(output) && (await health()).status === 200;
    }, 600_000);
    // "Watch enabled" comes before Compose has run the migrations again. Stopping the database
    // during them makes the whole command give up, and nothing is watched any more.
    const migrated = await waitFor('the migrations to run again', async () => {
      alive();
      const { State } = await inspect('migrate');
      return State.StartedAt !== migratedBefore && State.Status === 'exited' && State;
    }, 120_000);
    assert.equal(migrated.ExitCode, 0, `the migrations failed:\n${output.slice(-3000)}`);
    const before = await inspect('api');
    const marker = `outage-marker-${Date.now()}`;
    await composeOk(['stop', 'db']);
    // An imported module would need main.ts to change, so the probe only has to compile.
    await withTempFile(path('server', 'src', 'zz-outage-probe.ts'), `export const probe = '${marker}';\n`, async () => {
      await waitFor('the API to see the edit', async () => {
        alive();
        return (await compose(['exec', '-T', 'api', 'grep', '-q', marker, '/app/dist/zz-outage-probe.js'])).code === 0;
      }, 60_000);
      await waitUntilNotServing();
      await assertNotServingFor(OUTAGE_MS);
      await composeOk(['start', 'db']);
      await waitForHealth(200, 45_000);
      const recovered = await inspect('api');
      assert.equal(recovered.Id, before.Id, 'the container was replaced');
      assert.equal(recovered.State.StartedAt, before.State.StartedAt, 'the container restarted');
    });
  } finally {
    watch.kill('SIGINT');
    const forced = setTimeout(() => watch.kill('SIGKILL'), 30_000);
    await exited;
    clearTimeout(forced);
  }
});

test('[F5][F6] an API started while the database is frozen serves nothing, retries and recovers', async () => {
  await started();
  await composeOk(['pause', 'db']);
  await composeOk(['restart', 'api']);
  await waitUntilNotServing();
  // A frozen database never refuses the connection: the API has to give up on an attempt itself.
  await waitFor('a failed connection attempt to be logged', async () =>
    /Unable to connect to the database/i.test(await logs('api')), 60_000);
  assertNotServing(await health());
  await composeOk(['unpause', 'db']);
  await waitForHealth(200, 45_000);
});

test('[F6][R2] with a wrong password the API serves nothing', async () => {
  await started();
  await withSettings('api', { DATABASE_PASSWORD: 'wrong-password' }, async (files) => {
    await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'api'], { files });
    await waitUntilNotServing();
    await assertNotServingFor(OUTAGE_MS);
    const output = await logs('api');
    assert.match(output, /password authentication failed/i);
    assert.ok(!output.includes('wrong-password'), 'the password was printed');
  });
});

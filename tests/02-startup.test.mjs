// The one command, startup order, ports and live reload.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, test } from 'node:test';
import {
  ROOT, cleanEnv, cleanup, compose, composeArgs, composeOk, down, health, inspect, logs, path,
  preflight, sleep, sql, up, waitFor, waitForHealth, withTempFile,
} from './helpers.mjs';

let stack;
const started = () => (stack ??= up());
after(cleanup);

// Runs the documented command in the foreground, like a developer, then stops it.
async function withOneCommand(body) {
  await preflight();
  const child = spawn('docker', composeArgs(['up', '--build', '--watch', '--force-recreate']), {
    cwd: ROOT,
    env: cleanEnv(),
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('close', resolve));
  try {
    await waitFor('the one command to serve /health', async () => {
      assert.equal(child.exitCode, null, `the command stopped early:\n${output.slice(-3000)}`);
      return (await health()).status === 200;
    }, 600_000);
    await body(() => output);
  } finally {
    child.kill('SIGINT');
    const forced = setTimeout(() => child.kill('SIGKILL'), 30_000);
    await exited;
    clearTimeout(forced);
  }
}

test('[R1][R2] from a clean start, the one command serves GET /health with 200', async () => {
  await down();
  await composeOk(['down', '-v', '--rmi', 'local']);
  await withOneCommand(async () => {
    const response = await health();
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'ok');
    assert.deepEqual(await sql("select to_regclass('public.users')"), ['users']);
  });
});

test('[R12] editing a source file restarts the API with the new code, in the same container', async () => {
  const main = path('server', 'src', 'main.ts');
  const original = readFileSync(main, 'utf8');
  const marker = `reload-marker-${Date.now()}`;
  try {
    await withOneCommand(async (output) => {
      await waitFor('Compose watch to start', async () => /watch (enabled|started)/i.test(output()), 60_000);
      const before = await inspect('api');
      writeFileSync(main, `${original}\nconsole.log('${marker}');\n`);
      await waitFor('the edited code to run', async () => (await logs('api')).includes(marker), 120_000);
      await waitForHealth(200);
      assert.equal((await inspect('api')).Id, before.Id, 'the container was replaced');
    });
  } finally {
    writeFileSync(main, original);
  }
});

// A page or monitor that polls the API reuses one connection. If a request on it is in progress
// when an edit restarts the API, the old API must still stop, or the edit never runs.
test('[R12] an edit restarts the API even while a client keeps reusing its connection', async () => {
  await withOneCommand(async () => {
    const client = connect(3000, '127.0.0.1');
    await new Promise((resolve, reject) => client.once('connect', resolve).once('error', reject));
    client.on('error', () => {});
    let open = true;
    client.on('close', () => (open = false));
    client.resume();
    // The API waits for the rest of this body, so the request stays in progress.
    client.write('POST /nowhere HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{');
    const marker = `busy-marker-${Date.now()}`;
    await withTempFile(path('server', 'src', 'zz-busy-probe.ts'), `export const probe = '${marker}';\n`, async () => {
      // A new connection is refused once the old API has begun to stop.
      await waitForHealth(0, 120_000);
      client.write('}');
      // Then the client keeps asking on the same connection, like one that polls.
      const deadline = Date.now() + 30_000;
      while (open && Date.now() < deadline) {
        client.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n');
        await sleep(500);
      }
      client.destroy();
      assert.ok(!open, 'the old API kept serving the connection, so it never stopped');
      await waitForHealth(200, 120_000);
      const compiled = await compose(['exec', '-T', 'api', 'grep', '-q', marker, '/app/dist/zz-busy-probe.js']);
      assert.equal(compiled.code, 0, 'the edit did not reach the API');
    });
  });
});

test('[R5] startup order: database healthy, migrations exit with 0, then the API starts', async () => {
  await started();
  const [db, migrate, api] = await Promise.all(['db', 'migrate', 'api'].map(inspect));
  assert.equal(db.State.Health.Status, 'healthy');
  assert.equal(migrate.State.Status, 'exited');
  assert.equal(migrate.State.ExitCode, 0);
  assert.equal(api.State.Status, 'running');
  assert.ok(
    Date.parse(migrate.State.FinishedAt) <= Date.parse(api.State.StartedAt),
    'the API started before migrations finished',
  );
});

test('[R6][R16] the API runs on Node 24 and the database is PostgreSQL 18, both in containers', async () => {
  await started();
  const node = await composeOk(['exec', '-T', 'api', 'node', '--version']);
  assert.match(node.stdout, /^v24\./);
  const [version] = await sql('show server_version');
  assert.match(version, /^18\./);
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

test('[R18] ports 3000 and 5432 answer on localhost but not on the network address', async () => {
  await started();
  const external = Object.values(networkInterfaces())
    .flat()
    .filter((address) => address.family === 'IPv4' && !address.internal);
  for (const port of [3000, 5432]) {
    assert.ok(await canConnect('127.0.0.1', port), `port ${port} is closed on localhost`);
    for (const { address } of external) {
      assert.ok(!(await canConnect(address, port)), `port ${port} is open on ${address}`);
    }
  }
});

test('[R1] running the start command again on a running stack keeps it healthy', async () => {
  await started();
  await composeOk(['up', '--build', '-d']);
  await sleep(1000);
  await waitForHealth(200);
});

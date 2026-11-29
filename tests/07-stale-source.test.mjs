// After the one command, the running API matches the source on disk, whatever an earlier
// session copied into its container.
// [F1] reverted files, [F2] added files, [F3] deleted files, [F4] renamed files.
// [F7] other Compose commands put no old files back, [F8] data survives the recreated containers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ROOT, cleanEnv, cleanup, compose, composeArgs, composeOk, down, health, logs, path, preflight,
  inspect, sleep, sql, waitFor, waitForHealth,
} from './helpers.mjs';

after(cleanup);

// Runs the documented command in the foreground until `body` is done, then stops it with
// Ctrl+C. With `kill`, the command dies at once instead and leaves its containers running.
async function session(body, { kill = false } = {}) {
  await preflight();
  // Its own process group, because `docker` runs Compose as a child process.
  const child = spawn('docker', composeArgs(['up', '--build', '--watch', '--force-recreate']), {
    cwd: ROOT,
    env: cleanEnv(),
    detached: true,
  });
  // A detached command no longer gets the Ctrl+C that stops the tests.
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
  const exited = new Promise((resolve) => child.on('close', resolve));
  const alive = () =>
    assert.equal(child.exitCode, null, `the command stopped early:\n${output.slice(-3000)}`);
  try {
    await waitFor('the one command to serve /health', async () => {
      alive();
      return /watch (enabled|started)/i.test(output) && (await health()).status === 200;
    }, 600_000);
    await body();
  } finally {
    signal(kill ? 'SIGKILL' : 'SIGINT');
    const forced = setTimeout(() => signal('SIGKILL'), 30_000);
    await exited;
    clearTimeout(forced);
  }
}

const source = (name) => path('server', 'src', name);
const hash = (content) => createHash('sha1').update(content).digest('hex');

// "<hash> <file>" for every TypeScript file under server/src.
function hostSource() {
  const directory = path('server', 'src');
  return readdirSync(directory, { recursive: true })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => `${hash(readFileSync(join(directory, file)))} ${file}`)
    .sort();
}

async function containerSource() {
  const script = "cd /app/src && find . -type f -name '*.ts' -exec sha1sum {} +";
  const { stdout } = await composeOk(['exec', '-T', 'api', 'sh', '-c', script]);
  return stdout
    .trim()
    .split('\n')
    .map((line) => line.replace(/^(\w+)\s+\.\//, '$1 '))
    .sort();
}

const inContainer = async (name) =>
  (await compose(['exec', '-T', 'api', 'test', '-f', `/app/src/${name}`])).code === 0;

const logsSince = async (time) =>
  (await composeOk(['logs', '--no-color', '--since', time, 'api'])).output;

async function assertMatchesDisk() {
  assert.deepEqual(await containerSource(), hostSource(), 'the container source differs from disk');
  assert.equal((await health()).status, 200);
}

// Creates probe files that must not exist yet, and removes them afterwards.
async function withProbes(names, body) {
  for (const name of names) {
    assert.ok(!existsSync(source(name)), `${source(name)} already exists`);
  }
  try {
    return await body();
  } finally {
    for (const name of names) rmSync(source(name), { force: true });
  }
}

const probe = (value) => `export const probe = '${value}';\n`;

test('[F1] a file edited during watch and reverted while stopped runs the reverted code', async () => {
  await down();
  const main = source('main.ts');
  const original = readFileSync(main, 'utf8');
  const marker = `stale-marker-${Date.now()}`;
  try {
    await session(async () => {
      writeFileSync(main, `${original}\nconsole.log('${marker}');\n`);
      await waitFor('the edited code to run', async () => (await logs('api')).includes(marker), 120_000);
    });
    writeFileSync(main, original);
    const restarted = new Date().toISOString();
    await session(async () => {
      await assertMatchesDisk();
      const output = await logsSince(restarted);
      assert.match(output, /Nest application successfully started/);
      assert.ok(!output.includes(marker), 'the reverted code ran again');
    });
  } finally {
    writeFileSync(main, original);
  }
});

test('[F1] reverted and removed files are replaced even if the containers were left running', async () => {
  await down();
  const main = source('main.ts');
  const original = readFileSync(main, 'utf8');
  const marker = `left-running-marker-${Date.now()}`;
  const name = 'zz-left-running-probe.ts';
  await withProbes([name], async () => {
    try {
      await session(async () => {
        writeFileSync(main, `${original}\nconsole.log('${marker}');\n`);
        writeFileSync(source(name), probe('left running'), { flag: 'wx' });
        await waitFor('the edits to run', async () =>
          (await inContainer(name)) && (await logs('api')).includes(marker), 120_000);
      }, { kill: true });
      // Still serving: killing the command did not stop the containers.
      await waitForHealth(200, 60_000);
      writeFileSync(main, original);
      rmSync(source(name));
      await session(async () => {
        await waitFor('the container to match the disk', async () =>
          (await containerSource()).join() === hostSource().join(), 60_000);
        await assertMatchesDisk();
      });
    } finally {
      writeFileSync(main, original);
    }
  });
});

test('[F2] a file added during watch and removed while stopped is gone from the API', async () => {
  await down();
  const name = 'zz-added-probe.ts';
  await withProbes([name], async () => {
    await session(async () => {
      writeFileSync(source(name), probe('added'), { flag: 'wx' });
      await waitFor('the new file to be copied', () => inContainer(name), 120_000);
    });
    rmSync(source(name));
    await session(async () => {
      assert.ok(!(await inContainer(name)), 'the removed file is still in the container');
      await assertMatchesDisk();
    });
  });
});

test('[F3] a file deleted during watch and restored while stopped is back in the API', async () => {
  await down();
  const name = 'zz-deleted-probe.ts';
  await withProbes([name], async () => {
    writeFileSync(source(name), probe('deleted'), { flag: 'wx' });
    await session(async () => {
      assert.ok(await inContainer(name));
      rmSync(source(name));
      await waitFor('the file to be removed', async () => !(await inContainer(name)), 120_000);
    });
    writeFileSync(source(name), probe('deleted'), { flag: 'wx' });
    await session(async () => {
      assert.ok(await inContainer(name), 'the restored file is missing from the container');
      await assertMatchesDisk();
    });
  });
});

test('[F4] a file renamed during watch and renamed back while stopped has its old name', async () => {
  await down();
  const before = 'zz-renamed-probe.ts';
  const afterwards = 'zz-renamed-probe-new.ts';
  await withProbes([before, afterwards], async () => {
    writeFileSync(source(before), probe('renamed'), { flag: 'wx' });
    await session(async () => {
      renameSync(source(before), source(afterwards));
      await waitFor('the rename to be copied', async () =>
        (await inContainer(afterwards)) && !(await inContainer(before)), 120_000);
    });
    renameSync(source(afterwards), source(before));
    await session(async () => {
      assert.ok(await inContainer(before), 'the old name is missing');
      assert.ok(!(await inContainer(afterwards)), 'the new name is still there');
      await assertMatchesDisk();
    });
  });
});

test('[F7] other Compose commands run during watch leave the edited code in the API', async () => {
  await down();
  const main = source('main.ts');
  const original = readFileSync(main, 'utf8');
  const marker = `other-command-marker-${Date.now()}`;
  try {
    await session(async () => {
      writeFileSync(main, `${original}\nconsole.log('${marker}');\n`);
      await waitFor('the edited code to run', async () => (await logs('api')).includes(marker), 120_000);
      for (const args of [['up', 'migrate'], ['up', '-d']]) {
        await composeOk(args, { timeout: 120_000 });
        // Anything that puts old files back needs a moment to do it.
        await sleep(5000);
        await waitForHealth(200, 60_000);
        await assertMatchesDisk();
      }
    });
  } finally {
    writeFileSync(main, original);
  }
});

test('[F8] data survives a restart that recreates the database container', async () => {
  await down();
  let first;
  await session(async () => {
    await sql("create table zz_data_probe (value text); insert into zz_data_probe values ('keep-me')");
    first = (await inspect('db')).Id;
  });
  await session(async () => {
    assert.notEqual((await inspect('db')).Id, first, 'the database container was not recreated');
    assert.deepEqual(await sql('select value from zz_data_probe'), ['keep-me']);
  });
});

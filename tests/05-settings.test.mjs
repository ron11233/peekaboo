// Local default settings, .env overrides, and refusing bad settings.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  cleanup, composeConfig, composeOk, down, health, logs, path, sleep, sql, up, waitFor,
  withSettings, withTempFile,
} from './helpers.mjs';

let stack;
const started = () => (stack ??= up());
after(cleanup);

const SETTINGS = ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_USER', 'DATABASE_PASSWORD', 'DATABASE_NAME'];

const startApi = (files) => composeOk(['up', '-d', '--no-deps', '--force-recreate', 'api'], { files });

// The API must name the bad setting and never serve requests.
async function assertRefused(settings, name) {
  await started();
  await withSettings('api', settings, async (files) => {
    await startApi(files);
    await waitFor(`the API to report ${name}`, async () => (await logs('api')).includes(name), 60_000);
    for (let attempt = 0; attempt < 6; attempt++) {
      assert.equal((await health()).status, 0, 'the API is serving requests');
      await sleep(500);
    }
  });
}

test('[R13] Compose provides a default for every setting, without a .env file', async () => {
  const { services } = await composeConfig();
  for (const name of SETTINGS) {
    assert.ok(services.api.environment?.[name], `api has no default for ${name}`);
    assert.equal(services.migrate.environment?.[name], services.api.environment[name]);
  }
});

test('[R13] a .env file overrides the defaults for the database, migrations and API', async () => {
  const env = 'DATABASE_USER=other_user\nDATABASE_PASSWORD=other-password\nDATABASE_NAME=other_db\n';
  await down();
  try {
    await withTempFile(path('.env'), env, async () => {
      const { services } = await composeConfig();
      assert.equal(services.api.environment.DATABASE_PASSWORD, 'other-password');
      await composeOk(['up', '--build', '-d']);
      await waitFor('/health to return 200', async () => (await health()).status === 200);
      assert.deepEqual(await sql('select current_database(), current_user'), ['other_db|other_user']);
      assert.deepEqual(await sql("select to_regclass('public.users')"), ['users']);
    });
  } finally {
    stack = undefined;
    await down();
  }
});

for (const name of SETTINGS) {
  test(`[R14] the API refuses to start when ${name} is missing`, async () => {
    await assertRefused({ [name]: null }, name);
  });

  test(`[R14] the API refuses to start when ${name} is empty`, async () => {
    await assertRefused({ [name]: '' }, name);
  });
}

for (const port of ['abc', '0', '-1', '65536', '5432.5', '5432abc']) {
  test(`[R14] the API refuses to start when DATABASE_PORT is "${port}"`, async () => {
    await assertRefused({ DATABASE_PORT: port }, 'DATABASE_PORT');
  });
}

test('[R14] the API refuses to start when DATABASE_HOST is only spaces', async () => {
  await assertRefused({ DATABASE_HOST: '   ' }, 'DATABASE_HOST');
});

test('[R14] the refusal message does not print the password', async () => {
  const secret = 'do-not-print-this-secret';
  await assertRefused({ DATABASE_PORT: 'abc', DATABASE_PASSWORD: secret }, 'DATABASE_PORT');
  assert.ok(!(await logs('api')).includes(secret), 'the password was printed');
});

test('[R2] with a wrong database password, health never succeeds', async () => {
  await started();
  await withSettings('api', { DATABASE_PASSWORD: 'wrong-password' }, async (files) => {
    await startApi(files);
    await waitFor('the login to be rejected', async () =>
      /password authentication failed/i.test(await logs('api')), 60_000);
    for (let attempt = 0; attempt < 6; attempt++) {
      assert.notEqual((await health()).status, 200);
      await sleep(500);
    }
  });
});

test('[R14] with valid settings again, the API starts normally', async () => {
  await started();
  await startApi();
  await waitFor('/health to return 200', async () => (await health()).status === 200);
});

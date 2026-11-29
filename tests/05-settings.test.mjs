// The API refuses to start on a missing or invalid setting.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { cleanup, composeOk, health, logs, sleep, up, waitFor, withSettings } from './helpers.mjs';

let stack;
const started = () => (stack ??= up());
after(cleanup);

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

test('[R14] the API refuses to start when DATABASE_HOST is missing', async () => {
  await assertRefused({ DATABASE_HOST: null }, 'DATABASE_HOST');
});

test('[R14] the refusal message does not print the password', async () => {
  const secret = 'do-not-print-this-secret';
  await assertRefused({ DATABASE_PORT: 'abc', DATABASE_PASSWORD: secret }, 'DATABASE_PORT');
  assert.ok(!(await logs('api')).includes(secret), 'the password was printed');
});

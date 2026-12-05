// Slow name lookups at creation (ticket #21) must not stop the API. A real API whose resolver never
// answers for some names. The unit test of the same rule is in tests/46-address-rule.test.mjs.
//
// R3  a name that is not looked up within 5 seconds is accepted
// R22 slow lookups of some names leave the rest of the API working
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { TEST_MODE, assertStatus, request, signIn } from './auth-helpers.mjs';
import { FAKE_SHOP_FILE } from './first-check-helpers.mjs';
import { composeOk, down, health, path, sleep, waitForHealth, withSettings } from './helpers.mjs';

const files = (base = [path('compose.yaml')]) => [...base, FAKE_SHOP_FILE, path('tests', 'compose.slow-dns.yaml')];

after(async () => {
  // With every file, so that the extra network goes too.
  await composeOk(['down', '--remove-orphans', '-v'], { files: files() }).catch(() => {});
});

const create = async (session, pageAddress) => {
  const started = Date.now();
  const response = await request('POST', '/watches', {
    body: { pageAddress, selector: '#t', alternativeSelectors: [] },
    headers: { authorization: `Bearer ${session.accessToken}` },
  });
  return { ...response, ms: Date.now() - started };
};

test('[R22][R3] while many creations wait for slow names, they are accepted and health and sign-in still answer', async () => {
  await down();
  await withSettings('api', TEST_MODE, (base) => composeOk(['up', '--build', '-d'], { files: files(base) }));
  await waitForHealth(200);
  const session = await signIn();
  // Longer than the database pool keeps an idle connection, so that the API has to look the
  // database up again.
  await sleep(12_000);

  const creations = Array.from({ length: 8 }, () => create(session, `http://${randomUUID()}.slowtest.invalid/`));
  await sleep(1000);
  const during = await health();
  assert.equal(during.status, 200, `health while creations wait: ${during.text}`);
  assert.ok(during.ms < 3000, `health took ${during.ms} ms`);
  const started = Date.now();
  await signIn();
  assert.ok(Date.now() - started < 3000, `sign-in took ${Date.now() - started} ms`);

  for (const response of await Promise.all(creations)) {
    assertStatus(response, 201, 'a creation with a slow name');
    // The resolver really is slow, and the wait for it is limited.
    assert.ok(response.ms >= 4000 && response.ms < 8000, `a creation took ${response.ms} ms`);
  }
  // Once the slow lookups are over, names are checked again.
  await sleep(10_000);
  assertStatus(await create(session, 'http://localhost/'), 422, 'a name with an internal address');
});

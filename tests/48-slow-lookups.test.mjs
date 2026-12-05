// Slow name lookups (ticket #21) must not stop the API or a worker, or switch off the check. A real
// API and worker whose resolver never answers for some names. The unit test of the same rule is in tests/46-address-rule.test.mjs.
//
// R2  creation refuses a name with an internal address
// R3  a name that is not looked up within 5 seconds is accepted
// R8  an internal browser sub-request is blocked, and the page is still read
// R22 slow lookups of some names leave the rest of the API, and of a worker, working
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

test('[R22][R2] while names that are slow to look up keep arriving, an internal address is still refused at creation', async () => {
  const attacker = await signIn();
  const other = await signIn();
  const slow = [];
  const another = () => slow.push(create(attacker, `http://${randomUUID()}.slowtest.invalid/`));
  another();
  const flood = setInterval(another, 1000);
  try {
    await sleep(2500);
    // A name of an internal address that has to be looked up, and the name that stands for this machine.
    for (const pageAddress of ['http://db/', 'http://localhost/']) {
      const response = await create(other, pageAddress);
      assertStatus(response, 422, pageAddress);
      assert.ok(response.ms < 3000, `${pageAddress} took ${response.ms} ms`);
    }
  } finally {
    clearInterval(flood);
    // The slow ones were still waiting meanwhile, and are accepted or over the creation limit.
    for (const response of await Promise.all(slow)) assert.ok([201, 429].includes(response.status), response.text);
  }
});

// The same inside a worker ------------------------------------------------------------------------

const workerFiles = () => [...files(), path('tests', 'compose.slow-dns-worker.yaml')];

async function runInWorker(script) {
  await composeOk(['up', '-d', '--no-deps', 'worker'], { files: workerFiles() });
  const { stdout } = await composeOk(
    ['exec', '-T', 'worker', 'node', '--input-type=module', '-e', script], { files: workerFiles(), timeout: 150_000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

const SHOP = 'http://127.0.0.1:8081/_control/pages';
const shopPage = async (body) => {
  const name = `page-${randomUUID()}`;
  const response = await fetch(`${SHOP}/${name}`, { method: 'PUT', body: JSON.stringify({ body }) });
  assert.ok(response.ok, `the shop answered ${response.status}`);
  return `http://fake-shop:8080/${name}`;
};

test('[R22][R8] a page that asks for many names that are slow to look up leaves its browser worker working', async () => {
  const greedy = await shopPage(`<div id="t"></div><script>
    for (let n = 0; n < 20; n++) {
      fetch('http://http-' + n + '.slowtest.invalid/').catch(() => {});
      fetch('https://https-' + n + '.slowtest.invalid/').catch(() => {});
    }
    document.getElementById('t').textContent = 'asked for 40';
  </script>`);
  const plain = await shopPage('<div id="t">the next page</div>');
  const seen = await runInWorker(`
    import { lookup } from 'node:dns/promises';
    const { BrowserPageReader } = await import('/app/dist/first-check/browser-page-reader.js');
    const reader = new BrowserPageReader(100);
    const first = await reader.readPage(${JSON.stringify(greedy)}, '#t');
    // What the worker needs for its database and its queue.
    let started = Date.now();
    await lookup('db');
    const ownLookupMs = Date.now() - started;
    started = Date.now();
    const next = await reader.readPage(${JSON.stringify(plain)}, '#t');
    const nextMs = Date.now() - started;
    await reader.onModuleDestroy();
    console.log(JSON.stringify({ first, ownLookupMs, next, nextMs })); process.exit(0);`);
  assert.deepEqual(seen.first, { ok: true, text: 'asked for 40' });
  assert.ok(seen.ownLookupMs < 2000, `the lookup of the database took ${seen.ownLookupMs} ms`);
  assert.deepEqual(seen.next, { ok: true, text: 'the next page' });
  assert.ok(seen.nextMs < 15_000, `the next read took ${seen.nextMs} ms`);
});

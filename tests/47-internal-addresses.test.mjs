// Internal addresses are refused (ticket #21): at creation, when a page is read plainly or by the
// browser, redirects and browser sub-requests included, and in scheduled Checks. Through the API, the
// queues and the workers with their real browser. Nothing is faked but the websites. The unit tests
// of the address rule are in tests/46-address-rule.test.mjs.
//
// R2  creation refuses a written or looked-up non-public address with 422 address_not_allowed
// R3  creation accepts a name that cannot be looked up
// R4  the check runs after the other input checks and before the limits; a refusal does not count
// R5  address_not_allowed is a Failure reason like any page problem
// R6  a redirect to an internal address is refused by both reading methods, and the target gets nothing
// R7  a first Check refused by plain reading does not try the browser
// R8  an internal browser sub-request is blocked, and the page is still read
// R9  WebRTC cannot get past the proxy
// R10 a connection uses the address that was checked
// R11 an unreachable public site stays unreachable through the proxy, over HTTP and HTTPS
// R12 a fault in the proxy itself is our own error
// R13 public addresses are read, by both methods
// R14 ALLOWED_INTERNAL_HOSTS exempts exact host names, any port, in any letter case; nothing else
// R15 unset: nothing exempt. Set: a warning. Set with NODE_ENV production: no start
// R17 an existing Watch with an internal address is kept, and its Checks fail with the new reason
// R18 the email of a Watch Broken by the new reason has its own wording
// R19 the proxy listens on 127.0.0.1 only
//
// Contracts used inside the containers: dist/first-check/read-page.js exports readPagePlain, and
// dist/first-check/browser-page-reader.js exports BrowserPageReader (new (restartAfter), readPage,
// onModuleDestroy).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient, messageWith } from './alert-helpers.mjs';
import { TEST_MODE, assertStatus, byUser, request } from './auth-helpers.mjs';
import {
  BROWSER, PLAIN, closeBrowserCheckClient, insertMethodWatch, jobFor, resultsOf, sendTo, waitForEmpty,
  workerStarted,
} from './browser-check-helpers.mjs';
import {
  assertReason, assertValue, requestCount, scripted, setAnswers, waitForResult, watchOn,
} from './browser-helpers.mjs';
import { closeDeadLetterClient } from './dead-letter-helpers.mjs';
import {
  FAKE_SHOP_FILE, closeQueueClient, html, newSession, waitForQueueEmpty, watchRow, watchView,
} from './first-check-helpers.mjs';
import { setFailureCount } from './failure-helpers.mjs';
import { composeOk, down, logs, path, runOk, sql, waitFor, waitForHealth, withSettings } from './helpers.mjs';
import { checksOf, closeSchedulerQueueClient } from './scheduler-helpers.mjs';

const SETTING = 'ALLOWED_INTERNAL_HOSTS';
// The public-site service of compose.internal-net.yaml, and the link-local address of `internal`.
const PUBLIC_IP = '11.22.33.10';
const PUBLIC = `http://${PUBLIC_IP}:8080`;
const LINK_LOCAL = '169.254.77.10';
const READERS = ['worker', 'check-worker', 'browser-check-worker'];
const USERS_OF_THE_SETTING = ['api', ...READERS];

const files = (base = [path('compose.yaml')]) =>
  [...base, FAKE_SHOP_FILE, path('tests', 'compose.step-shop.yaml'), path('tests', 'compose.internal-net.yaml')];

// The stack ----------------------------------------------------------------------------------------

const answers = (url) => async () => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
};

async function containerOf(service) {
  const { stdout } = await composeOk(['ps', '-a', '-q', service], { files: files() });
  assert.ok(stdout.trim(), `No container exists for service "${service}"`);
  return JSON.parse((await runOk('docker', ['inspect', stdout.trim()])).stdout)[0];
}

const addressOf = async (service) =>
  (await containerOf(service)).NetworkSettings.Networks['peekaboo-test_default'].IPAddress;

let internalIp;
let stack;
const started = () =>
  (stack ??= (async () => {
    await down();
    await withSettings('api', TEST_MODE, (base) => composeOk(['up', '--build', '-d'], { files: files(base) }));
    await waitForHealth(200);
    for (const port of [8081, 8082]) {
      await waitFor(`the shop on ${port}`, answers(`http://127.0.0.1:${port}/_control/requests/x`), 60_000);
    }
    for (const port of [8083, 8084]) {
      await waitFor(`the server on ${port}`, answers(`http://127.0.0.1:${port}/_control/log`), 60_000);
    }
    // The tests alone decide when scheduled jobs are sent.
    await composeOk(['stop', 'scheduler'], { files: files() });
    for (const service of READERS) await workerStarted(service);
    internalIp = await addressOf('internal');
    assert.match(internalIp, /^(10|172|192)\./, 'the internal server has no private address');
  })());

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  closeDeadLetterClient();
  closeBrowserCheckClient();
  // With every file, so that the extra networks go too.
  await composeOk(['down', '--remove-orphans', '-v'], { files: files() }).catch(() => {});
});

// The servers of compose.internal-net.yaml ---------------------------------------------------------

const control = async (port, route, options = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}/_control/${route}`, { ...options, signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, `${route}: ${response.status}`);
  return response;
};
const forgetInternal = () => control(8083, 'log', { method: 'DELETE' });
const internalLog = async () => (await control(8083, 'log')).json();
const assertInternalUntouched = async (what) =>
  assert.deepEqual(await internalLog(), { requests: [], tcp: 0, udp: 0 }, `${what}: something reached the internal server`);

// A page on the public site.
async function publicPage(body, options = {}) {
  const name = `page-${randomUUID()}`;
  await control(8084, `pages/${name}`, { method: 'PUT', body: JSON.stringify({ body, ...options }) });
  return `${PUBLIC}/${name}`;
}
const redirect = (location) => ({ status: 302, headers: { location } });
const nothing = { body: html('<p>nothing</p>') };

// Scripts inside a container -----------------------------------------------------------------------

// Replaces the lookup of Node for the names in `names`: name -> the address of each lookup in turn,
// the last one from then on. Nothing else knows these names.
const FAKE_DNS = `
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
const names = {};
const asked = {};
const original = dns.lookup;
const promised = dns.promises.lookup;
const next = (host) => {
  asked[host] = (asked[host] ?? 0) + 1;
  return { address: names[host][Math.min(asked[host], names[host].length) - 1], family: 4 };
};
dns.lookup = (host, options, callback) => {
  if (!names[host]) return original(host, options, callback);
  const done = callback ?? options;
  const found = next(host);
  process.nextTick(() => (options.all ? done(null, [found]) : done(null, found.address, found.family)));
};
dns.promises.lookup = async (host, options = {}) => {
  if (!names[host]) return promised(host, options);
  const found = next(host);
  return options.all ? [found] : found;
};
syncBuiltinESMExports();
`;
const PLAIN_READER = `const { readPagePlain } = await import('/app/dist/first-check/read-page.js');`;
const BROWSER_READER = `
const { BrowserPageReader } = await import('/app/dist/first-check/browser-page-reader.js');
const reader = new BrowserPageReader(100);
`;

// Runs the script, which prints one line of JSON last.
async function runIn(service, script) {
  const { stdout } = await composeOk(
    ['exec', '-T', service, 'node', '--input-type=module', '-e', script], { files: files(), timeout: 150_000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
const finish = (value) => `console.log(JSON.stringify(${value})); process.exit(0);`;
const outcome = (result) => (result.ok ? result.text : result.reason);

// Creation -----------------------------------------------------------------------------------------

const create = (session, pageAddress, selector = '#t') =>
  request('POST', '/watches', {
    body: { pageAddress, selector, alternativeSelectors: [] },
    headers: { authorization: `Bearer ${session.accessToken}` },
  });

const rowsOf = async (table, session) =>
  Number((await sql(`select count(*) from ${table} where ${byUser(session.userId)}`))[0]);

function assertRefused(response, what) {
  assertStatus(response, 422, what);
  assert.equal(response.body?.reason, 'address_not_allowed', `${what}: ${response.text}`);
  assert.match(response.body.message ?? '', /not allowed/i, what);
}

test('[R2][R14] creation refuses internal, loopback and link-local addresses in every spelling, and names that resolve to one', async () => {
  await started();
  const session = await newSession();
  const decimal = internalIp.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const refused = [
    'http://127.0.0.1/', 'http://127.8.9.10:3000/health', 'http://10.0.0.1/x', 'http://172.16.0.1/', 'http://192.168.1.1/',
    'http://100.64.0.1/', 'http://169.254.169.254/latest/meta-data/', 'https://[::1]/', 'http://[fe80::1]/',
    'http://[fd00::1]:8080/', 'http://[::ffff:8.8.8.8]/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.1/',
    'http://0/', `http://${decimal}:8080/`,
    // Names that resolve to one.
    'http://localhost:3000/health', 'HTTP://LOCALHOST/', 'http://db:5432/', 'http://localstack:4566/',
    'http://fake-inbox:8025/', 'http://internal:8080/x',
    // Other services, and the exempt shop by its raw address.
    `http://${internalIp}:8080/x`, `http://${await addressOf('fake-shop')}:8080/x`, `http://${await addressOf('step-shop')}:8080/x`,
  ];
  for (const pageAddress of refused) assertRefused(await create(session, pageAddress), pageAddress);
  assert.equal(await rowsOf('watches', session), 0, 'a refused creation left a Watch');
});

test('[R2][R3][R13][R14] creation accepts a public address, a name that cannot be looked up and the exempt names on any port', async () => {
  await started();
  const session = await newSession();
  assertRefused(await create(session, 'http://localhost/'), 'the control');
  for (const pageAddress of [
    `${PUBLIC}/x`, `http://no-such-host-${randomUUID()}.invalid/page`, 'http://fake-shop:22/x', 'http://FAKE-SHOP:8080/x',
    'http://step-shop:8080/x',
  ]) {
    assertStatus(await create(session, pageAddress), 201, pageAddress);
  }
  await waitForQueueEmpty(120_000);
});

test('[R4] other input errors come first, the limits come after, and a refused creation does not count', async () => {
  await started();
  const session = await newSession();
  const internal = 'http://127.0.0.1/';
  const invalid = await create(session, internal, '[[');
  assertStatus(invalid, 400, 'a bad selector with an internal address');
  assert.equal(invalid.body.reason, 'invalid_input');
  for (let attempt = 0; attempt < 11; attempt += 1) assertRefused(await create(session, internal), `attempt ${attempt}`);
  assert.equal(await rowsOf('watch_creations', session), 0, 'a refused creation was counted');

  await sql(`insert into watches (user_id, page_address, selector, alternative_selectors, status)
    select '${session.userId}', 'http://fake-shop:8080/seed', '#t', '{}', 'pending' from generate_series(1, 20)`);
  assertStatus(await create(session, 'http://fake-shop:8080/one-more'), 429, 'the User is at the limit');
  assertRefused(await create(session, internal), 'at the limit');
});

test('[R15] the API and every reading worker log a warning when ALLOWED_INTERNAL_HOSTS is set', async () => {
  await started();
  for (const service of USERS_OF_THE_SETTING) {
    const warned = (await logs(service)).split('\n').some((line) => line.includes('WARN') && line.includes(SETTING));
    assert.ok(warned, `${service} did not warn about ${SETTING}`);
  }
});

// Redirects ----------------------------------------------------------------------------------------

// First Checks of these pages must all end with address_not_allowed, after `loads` requests each.
async function assertRefusedPages(cases, loads) {
  const launched = [];
  for (const [name, answersOfPage] of cases) {
    const page = await setAnswers(answersOfPage);
    launched.push({ name, page, ...(await watchOn(page.address)) });
  }
  for (const { name, page, id } of launched) {
    assertReason(await waitForResult(id, 120_000), 'address_not_allowed', name);
    assert.equal(await requestCount(page.path), loads, `${name}: requests of the first page`);
  }
  await waitForQueueEmpty();
}

test('[R5][R6][R7] a redirect to an internal address is address_not_allowed in plain reading, without the browser, and the target gets nothing', async () => {
  await started();
  await forgetInternal();
  const hop = await setAnswers([redirect(`http://${internalIp}:8080/after-two-steps`)]);
  const decimal = internalIp.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  await assertRefusedPages([
    ['a written address', [redirect(`http://${internalIp}:8080/by-address`)]],
    ['a name', [redirect('http://internal:8080/by-name')]],
    ['a link-local address', [redirect(`http://${LINK_LOCAL}:8080/link-local`)]],
    ['a decimal address', [redirect(`http://${decimal}:8080/decimal`)]],
    ['HTTPS', [redirect(`https://${internalIp}:9000/tls`)]],
    ['loopback', [redirect('http://127.0.0.1:81/loopback')]],
    ['IPv6 loopback', [redirect('http://[::1]:81/loopback')]],
    ['a second step', [redirect(hop.address)]],
  ], 1);
  await assertInternalUntouched('plain reading');
  // A redirect to an allowed page is still followed.
  const target = await setAnswers([{ body: html('<div id="t">moved here</div>') }]);
  const from = await setAnswers([redirect(target.address)]);
  assertValue(await waitForResult((await watchOn(from.address)).id), 'moved here', 'plain');
});

test('[R5][R6] a redirect or a script that sends the browser to an internal address is address_not_allowed, and the target gets nothing', async () => {
  await started();
  await forgetInternal();
  const hop = await setAnswers([redirect(`http://${internalIp}:8080/after-two-steps`)]);
  const navigate = (target) => ({ body: scripted('<p>nothing</p>', `location.replace(${JSON.stringify(target)});`) });
  // The plain request gets a page without the element, so that the browser tries.
  await assertRefusedPages([
    ['a written address', [nothing, redirect(`http://${internalIp}:8080/by-address`)]],
    ['a name', [nothing, redirect('http://internal:8080/by-name')]],
    ['a link-local address', [nothing, redirect(`http://${LINK_LOCAL}:8080/link-local`)]],
    ['HTTPS', [nothing, redirect(`https://${internalIp}:9000/tls`)]],
    ['loopback', [nothing, redirect('http://127.0.0.1:81/loopback')]],
    ['localhost', [nothing, redirect('http://localhost:81/loopback')]],
    ['a second step', [nothing, redirect(hop.address)]],
    ['a script', [nothing, navigate(`http://${internalIp}:8080/by-script`)]],
    ['a script over HTTPS', [nothing, navigate(`https://${internalIp}:9000/by-script`)]],
  ], 2);
  await assertInternalUntouched('the browser');
});

// Sub-requests -------------------------------------------------------------------------------------

test('[R8] internal scripts, images, frames, fetches and WebSockets of a page reach nothing, and the element is still read', async () => {
  await started();
  await forgetInternal();
  const redirected = await setAnswers([redirect(`http://${internalIp}:8080/redirected-image`)]);
  const page = await setAnswers([{ body: scripted('<div id="t"></div>', `
    const attempts = [];
    const attempt = (start) => attempts.push(new Promise((done) => { start(done); setTimeout(done, 3000); }));
    const add = (tag, src) => attempt((done) => {
      const element = document.createElement(tag);
      element.onload = element.onerror = done;
      element.src = src;
      document.body.append(element);
    });
    const request = (url) => attempt((done) => fetch(url, { mode: 'no-cors' }).then(done, done));
    const socket = (url) => attempt((done) => { const ws = new WebSocket(url); ws.onopen = ws.onerror = done; });
    for (const host of ${JSON.stringify([internalIp, 'internal', LINK_LOCAL])}) {
      add('script', 'http://' + host + ':8080/script');
      add('img', 'http://' + host + ':8080/image');
      add('iframe', 'http://' + host + ':8080/frame');
      request('http://' + host + ':8080/fetch');
      request('https://' + host + ':9000/tls');
      socket('ws://' + host + ':8080/socket');
      socket('ws://' + host + ':9000/socket');
    }
    add('img', '/${redirected.path}');
    attempt((done) => {
      const code = "fetch('http://${internalIp}:8080/from-a-worker', { mode: 'no-cors' }).catch(() => {}).then(() => postMessage(1))";
      new Worker(URL.createObjectURL(new Blob([code]))).onmessage = done;
    });
    Promise.all(attempts).then(() => fetch(location.href)).then((own) => {
      document.getElementById('t').textContent = 'read, own request ' + own.status;
    });`) }]);
  const { id } = await watchOn(page.address);
  assertValue(await waitForResult(id), 'read, own request 200', 'browser');
  await waitForQueueEmpty();
  await assertInternalUntouched('sub-requests');
});

test('[R8] sub-requests to localhost and loopback addresses of the worker itself reach nothing, and the element is still read', async () => {
  await started();
  const page = await setAnswers([{ body: scripted('<div id="t"></div>', `
    const port = new URLSearchParams(location.search).get('port');
    const attempts = ['127.0.0.1', 'localhost', '127.1.2.3', '[::1]', '0.0.0.0'].flatMap((host) => [
      fetch('http://' + host + ':' + port + '/fetch', { mode: 'no-cors' }).catch(() => {}),
      new Promise((done) => { const ws = new WebSocket('ws://' + host + ':' + port + '/'); ws.onopen = ws.onerror = done; }),
    ]);
    Promise.all(attempts).then(() => { document.getElementById('t').textContent = 'read'; });`) }]);
  const seen = await runIn('worker', `
    import { createServer } from 'node:net';
    let connections = 0;
    const listener = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise((done) => listener.listen(0, '::', done));
    ${BROWSER_READER}
    const result = await reader.readPage(${JSON.stringify(page.address)} + '?port=' + listener.address().port, '#t');
    await reader.onModuleDestroy();
    ${finish('{ result, connections }')}`);
  assert.deepEqual(seen, { result: { ok: true, text: 'read' }, connections: 0 });
});

test('[R9] WebRTC of a page, by STUN, TURN and a peer at an internal address, sends nothing there', async () => {
  await started();
  await forgetInternal();
  const servers = [internalIp, LINK_LOCAL].flatMap((host) => [
    { urls: `stun:${host}:9000` },
    { urls: `turn:${host}:9000?transport=udp`, username: 'u', credential: 'p' },
    { urls: `turn:${host}:9000?transport=tcp`, username: 'u', credential: 'p' },
  ]);
  const page = await setAnswers([{ body: scripted('<div id="t"></div>', `
    (async () => {
      const connection = new RTCPeerConnection({ iceServers: ${JSON.stringify(servers)} });
      connection.createDataChannel('data');
      await connection.setLocalDescription(await connection.createOffer());
      const peer = new RTCPeerConnection();
      await peer.setRemoteDescription(connection.localDescription);
      await connection.setRemoteDescription(await peer.createAnswer());
      for (const candidate of [
        'candidate:1 1 udp 2122260223 ${internalIp} 9000 typ host',
        'candidate:2 1 tcp 1518280447 ${internalIp} 9000 typ host tcptype passive',
      ]) await connection.addIceCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 });
      setTimeout(() => { document.getElementById('t').textContent = 'WebRTC tried'; }, 3000);
    })();`) }]);
  const { id } = await watchOn(page.address);
  assertValue(await waitForResult(id), 'WebRTC tried', 'browser');
  await waitForQueueEmpty();
  await assertInternalUntouched('WebRTC');
});

// Public addresses and the checked address ---------------------------------------------------------

test('[R13][R6] a public address is read by both methods, WebSocket and POST included, and its redirect to an internal one is refused', async () => {
  await started();
  await forgetInternal();
  const plain = await publicPage(html('<div id="t">public and plain</div>'));
  const browser = await publicPage(scripted('<div id="t"></div>', `
    const echo = fetch('/echo', { method: 'POST', body: 'hello' }).then((answer) => answer.text());
    const socket = new Promise((done) => { new WebSocket('ws://' + location.host + '/socket').onmessage = (event) => done(event.data); });
    Promise.all([echo, socket]).then((texts) => { document.getElementById('t').textContent = texts.join(', '); });`));
  const moved = await publicPage('', redirect(`http://${internalIp}:8080/from-public`));
  assertValue(await waitForResult((await watchOn(plain)).id), 'public and plain', 'plain');
  assertValue(await waitForResult((await watchOn(browser)).id), 'POST hello, socket works', 'browser');
  assertReason(await waitForResult((await watchOn(moved)).id), 'address_not_allowed', 'a redirect from a public page');
  await waitForQueueEmpty();
  await assertInternalUntouched('a public page');
});

// A name whose first lookup gives `first` and every later one `then`.
const moving = (page, host) => page.replace(PUBLIC_IP, host);

for (const [method, service, setup, read, close] of [
  ['plain', 'check-worker', PLAIN_READER, 'readPagePlain', ''],
  ['browser', 'worker', BROWSER_READER, 'reader.readPage', 'await reader.onModuleDestroy();'],
]) {
  test(`[R10][R2] ${method} reading connects to the address that was checked, even when the next lookup differs`, async () => {
    await started();
    await forgetInternal();
    const page = await publicPage(html('<div id="t">the checked address</div>'));
    const results = await runIn(service, `
      ${FAKE_DNS}
      names['outward.test'] = [${JSON.stringify(PUBLIC_IP)}, ${JSON.stringify(internalIp)}];
      names['inward.test'] = [${JSON.stringify(internalIp)}, ${JSON.stringify(PUBLIC_IP)}];
      names['both.test'] = [${JSON.stringify(internalIp)}];
      ${setup}
      const results = [];
      for (const address of ${JSON.stringify([
        moving(page, 'outward.test'), moving(page, 'inward.test'), moving(page, 'both.test'),
        `http://${internalIp}:8080/written`, `https://${internalIp}:9000/written`,
      ])}) results.push(await ${read}(address, '#t'));
      ${close}
      ${finish('results')}`);
    assert.deepEqual(results.map(outcome), [
      'the checked address', 'address_not_allowed', 'address_not_allowed', 'address_not_allowed', 'address_not_allowed',
    ]);
    await assertInternalUntouched(method);
  });
}

test('[R19] the proxy of a browser listens on 127.0.0.1 only, on a port of its own, until the reader is closed', async () => {
  await started();
  const page = await publicPage(html('<div id="t">read</div>'));
  const seen = await runIn('worker', `
    import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
    const listening = () => {
      const own = new Set(readdirSync('/proc/self/fd').map((fd) => {
        try { return /^socket:\\[(\\d+)\\]$/.exec(readlinkSync('/proc/self/fd/' + fd))?.[1]; } catch { return undefined; }
      }));
      return ['tcp', 'tcp6'].flatMap((table) => readFileSync('/proc/net/' + table, 'utf8').trim().split('\\n').slice(1))
        .map((line) => line.trim().split(/\\s+/))
        .filter((fields) => fields[3] === '0A' && own.has(fields[9]))
        .map((fields) => fields[1]);
    };
    ${BROWSER_READER}
    const other = new BrowserPageReader(100);
    const results = [await reader.readPage(${JSON.stringify(page)}, '#t'), await other.readPage(${JSON.stringify(page)}, '#t')];
    const during = listening();
    await reader.onModuleDestroy();
    await other.onModuleDestroy();
    await new Promise((done) => setTimeout(done, 500));
    ${finish('{ results, during, afterwards: listening() }')}`);
  assert.deepEqual(seen.results.map(outcome), ['read', 'read']);
  assert.equal(seen.during.length, 2, `not one listener for each reader: ${seen.during}`);
  for (const address of seen.during) assert.match(address, /^0100007F:/, 'listening on more than 127.0.0.1');
  assert.notEqual(seen.during[0], seen.during[1]);
  assert.deepEqual(seen.afterwards, []);
});

test('[R12] a fault in the proxy itself, over HTTP or HTTPS, is an error of our own and no result', async () => {
  await started();
  const page = await publicPage(html('<div id="t">read</div>'));
  const seen = await runIn('worker', `
    import dns from 'node:dns';
    import { syncBuiltinESMExports } from 'node:module';
    ${BROWSER_READER}
    const read = async (address) => {
      try {
        return { result: await reader.readPage(address, '#t') };
      } catch (error) {
        return { threw: true };
      }
    };
    const before = await read(${JSON.stringify(page)});
    const original = dns.lookup;
    dns.lookup = () => { throw new TypeError('a fault of our own'); };
    syncBuiltinESMExports();
    const http = await read('http://fault.test:8080/page');
    const https = await read('https://fault.test:8443/page');
    dns.lookup = original;
    syncBuiltinESMExports();
    const afterwards = await read(${JSON.stringify(page)});
    await reader.onModuleDestroy();
    ${finish('{ before, http, https, afterwards }')}`);
  const ok = { result: { ok: true, text: 'read' } };
  assert.deepEqual(seen, { before: ok, http: { threw: true }, https: { threw: true }, afterwards: ok });
});

// Scheduled Checks ---------------------------------------------------------------------------------

const dueIn = async (id) =>
  Number((await sql(`select extract(epoch from next_due_at - now()) from (${watchView(`id = '${id}'`)}) v`))[0]);

// One scheduled Check of each Watch, [name, method, address, reason].
async function checkOnce(cases) {
  const watches = [];
  for (const [name, method, address, reason] of cases) {
    const id = await insertMethodWatch(method, { address, baseline: 'old' });
    watches.push({ name, reason, id });
    await sendTo(method === 'plain' ? PLAIN : BROWSER, await jobFor(id));
  }
  await waitForEmpty(PLAIN);
  await waitForEmpty(BROWSER, 150_000);
  for (const { name, reason, id } of watches) {
    assert.deepEqual(await resultsOf(id), [['failed', null, reason]], name);
  }
  return watches;
}

test('[R11][R14] through the proxy an unreachable public site or exempt port stays unreachable, over HTTP and HTTPS, unlike an internal one', async () => {
  await started();
  await forgetInternal();
  const unknown = `no-such-host-${randomUUID()}.invalid`;
  await checkOnce([
    ['a refused connection', 'browser', `http://${PUBLIC_IP}:9/x`, 'unreachable'],
    ['a refused connection over HTTPS', 'browser', `https://${PUBLIC_IP}:9/x`, 'unreachable'],
    ['a broken TLS handshake', 'browser', `https://${PUBLIC_IP}:9000/x`, 'unreachable'],
    ['no machine at the address', 'browser', 'http://11.22.33.99:8080/x', 'unreachable'],
    ['an unknown name', 'browser', `http://${unknown}/x`, 'unreachable'],
    ['an unknown name over HTTPS', 'browser', `https://${unknown}/x`, 'unreachable'],
    ['an exempt name on a closed port', 'browser', 'http://step-shop:9/x', 'unreachable'],
    ['an internal address', 'browser', `http://${internalIp}:8080/x`, 'address_not_allowed'],
    ['an internal address over HTTPS', 'browser', `https://${internalIp}:9000/x`, 'address_not_allowed'],
  ]);
  await assertInternalUntouched('the browser');
});

test('[R5][R17][R6] scheduled Checks of Watches with internal addresses or redirects record address_not_allowed, and keep the Watch for a retry', async () => {
  await started();
  await forgetInternal();
  const away = redirect(`http://${internalIp}:8080/scheduled`);
  const plainRedirect = await setAnswers([away]);
  const browserRedirect = await setAnswers([away]);
  const watches = await checkOnce([
    ['an internal Watch read plainly', 'plain', `http://${internalIp}:8080/kept`, 'address_not_allowed'],
    ['an internal Watch read by the browser', 'browser', 'http://internal:8080/kept', 'address_not_allowed'],
    ['a redirect read plainly', 'plain', plainRedirect.address, 'address_not_allowed'],
    ['a redirect read by the browser', 'browser', browserRedirect.address, 'address_not_allowed'],
  ]);
  for (const { name, id } of watches) {
    const row = await watchRow(id);
    assert.deepEqual([row.status, row.baseline, row.failure_count, row.failure_reason], ['active', 'old', 1, null], name);
    const seconds = await dueIn(id);
    assert.ok(seconds > 600 && seconds <= 900, `${name}: due again in ${seconds} s`);
  }
  await assertInternalUntouched('scheduled Checks');
});

test('[R5][R18] the 5th address_not_allowed in a row makes the Watch Broken, and its email says why', async () => {
  await started();
  const baseline = `last value ${randomUUID()}`;
  const id = await insertMethodWatch('plain', { address: `http://${internalIp}:8080/broken`, baseline });
  await setFailureCount(id, 4);
  await sendTo(PLAIN, await jobFor(id));
  await waitForEmpty(PLAIN);
  assert.equal((await checksOf(id)).length, 1);
  const row = await watchRow(id);
  assert.deepEqual([row.status, row.failure_reason, row.next_due_at], ['broken', 'address_not_allowed', null]);
  assert.deepEqual((await alertsOf(id)).map((alert) => alert.type), ['broken']);
  const message = await messageWith(baseline, 60_000);
  const wording = 'the page, or where it redirects to, is at an address that is not allowed';
  assert.ok(message.text.includes(wording), message.text);
  assert.ok(message.html.includes(wording), message.html);
});

// The setting --------------------------------------------------------------------------------------

// Recreates services with settings changed in each; `null` removes one.
async function recreate(services, settings) {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  const override = join(directory, 'override.yaml');
  const lines = Object.entries(settings)
    .map(([key, value]) => `      ${key}: ${value === null ? '!reset null' : JSON.stringify(value)}`).join('\n');
  writeFileSync(override, `services:\n${services.map((service) => `  ${service}:\n    environment:\n${lines}\n`).join('')}`);
  // Compose ignores `!reset` for a key that compose.fake-shop.yaml adds, so leave that file out.
  const base = settings[SETTING] === null ? [path('compose.yaml')] : files();
  try {
    // After the other files, so that it wins over their settings.
    await composeOk(['up', '-d', '--no-deps', '--force-recreate', ...services], { files: [...base, override] });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Kept last: these leave the services with other settings.

test('[R15] the API and every reading worker refuse to start with ALLOWED_INTERNAL_HOSTS when NODE_ENV is production', async () => {
  await started();
  await recreate(USERS_OF_THE_SETTING, { NODE_ENV: 'production' });
  for (const service of USERS_OF_THE_SETTING) {
    await waitFor(`${service} to exit`, async () => (await containerOf(service)).State.Status === 'exited', 60_000);
    assert.notEqual((await containerOf(service)).State.ExitCode, 0, `${service} exited without an error`);
    assert.ok((await logs(service)).includes(SETTING), `${service} did not name the setting`);
  }
});

test('[R14][R15] without the setting the services start in production with no warning, and the fake shop is an internal address like any other', async () => {
  await started();
  await recreate(USERS_OF_THE_SETTING, { NODE_ENV: 'production', [SETTING]: null });
  await waitForHealth(200);
  for (const service of READERS) await workerStarted(service);
  for (const service of USERS_OF_THE_SETTING) {
    assert.ok(!(await logs(service)).includes(SETTING), `${service} mentions the unset setting`);
  }
  // Test mode, to sign in, cannot be on in production.
  await recreate(['api'], { ...TEST_MODE, [SETTING]: null });
  await waitForHealth(200);
  const session = await newSession();
  assertRefused(await create(session, 'http://fake-shop:8080/x'), 'fake-shop');
  assertStatus(await create(session, `${PUBLIC}/x`), 201, 'a public address');
});

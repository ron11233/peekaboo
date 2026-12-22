// Listing and deleting Watches in the Chrome extension (ticket #27). The real unpacked extension
// runs in Playwright's Chromium, against the Compose stack in test mode with the fake shop. Watches
// are created through the API, their first Check is let finish, and then they are set to Active,
// Broken or Pending with a Change or a reason by SQL. Google's window is replaced inside the
// extension, as in tests/53-extension-sign-in.test.mjs.
//
// R1  Signed in, the popup lists the User's own Watches, newest first, and never another User's.
// R2  Each row shows the host as a link that opens the full address in a new tab (full address on
//     hover), the status in words (Active "Watching", Pending "Waiting for confirmation", Broken
//     "Stopped") and the value ("Value: <value>").
// R3  A Watch with a Change shows "Last change: old → new · <local date and time>"; one without
//     shows "No changes yet".
// R4  Delete → Yes removes the row, and GET /watches no longer has it; Delete → No keeps it.
// R5  A Delete answering 404 removes the row with no message.
// R6  A Broken Watch shows "Stopped: <reason sentence>. Create a new Watch to keep watching."; with
//     an unknown or missing reason, "Stopped." and the advice.
// R7  A Pending Watch shows "Waiting for confirmation", and its reason sentence without the
//     advice when it has one, and has only Delete.
// R8  The extension's reason sentences equal the Broken email's, for every reason code.
// R9  Page text containing HTML is shown as text, never run as HTML.
// R10 A long value shows on one line, cut off with "…", with the full text on hover.
// R11 No Watches → "No Watches yet."; signed out → no list.
// R12 Sign-in ended while loading or deleting → "Your sign-in has ended, please sign in again" and
//     no list. API down or 5xx → "Can't reach Peekaboo, try again", and a failed Delete keeps the
//     row.
// R13 The popup asks the background: { type: 'listWatches' } → { watches } or { problem };
//     { type: 'deleteWatch', id } → { ok: true } (204 or 404) or { problem }.
// R14 No tokens or page values are logged.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import {
  TEST_MODE, account, assertStatus, request, signIn, signJwt, usersOf,
} from './auth-helpers.mjs';
import {
  closeQueueClient, html, setPage, watchRow, withShop,
} from './first-check-helpers.mjs';
import { setDue } from './scheduler-helpers.mjs';
import {
  cleanup, composeOk, down, path, sleep, sql, waitFor, waitForHealth, withSettings,
} from './helpers.mjs';

const EXTENSION = path('extension');
const SIGN_IN = 'Sign in with Google';
const ENDED = 'Your sign-in has ended, please sign in again';
const UNREACHABLE = "Can't reach Peekaboo, try again";
const NO_WATCHES = 'No Watches yet.';
const ADVICE = 'Create a new Watch to keep watching.';
const WAIT = { timeout: 20_000 };

const profiles = [];
const browsers = new Set();

// Like startFirstCheckStack, with more time for the API to compile, as in the sign-in tests.
before(async () => {
  await down();
  await withSettings('api', TEST_MODE, async (files) => {
    await composeOk(['up', '--build', '-d'], { files: withShop(files) });
    await waitForHealth(200, 300_000);
  });
  await waitFor('the fake shop to answer', async () => {
    try {
      return (await fetch('http://127.0.0.1:8081/_control/requests/x', { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      return false;
    }
  }, 60_000);
});
after(async () => {
  for (const browser of browsers) await browser.context.close().catch(() => {});
  for (const directory of profiles) rmSync(directory, { recursive: true, force: true });
  closeQueueClient();
  await cleanup();
});

// The browser ----------------------------------------------------------------------------------

// Starts Chromium with the unpacked extension, in a new profile. Dates are shown in Tokyo time, in
// British English.
async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'peekaboo-extension-'));
  profiles.push(profile);
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    locale: 'en-GB',
    timezoneId: 'Asia/Tokyo',
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  const errors = [];
  const logged = [];
  context.on('weberror', (error) => errors.push(String(error.error())));
  context.on('console', (message) => logged.push(message.text()));
  let worker = context.serviceWorkers()[0];
  try {
    worker ??= await context.waitForEvent('serviceworker', { timeout: 20_000 });
  } catch (error) {
    await context.close();
    throw error;
  }
  const browser = {
    context,
    worker,
    id: new URL(worker.url()).host,
    errors,
    logged,
    async close() {
      browsers.delete(browser);
      await context.close();
    },
  };
  browsers.add(browser);
  return browser;
}

async function openPopup(browser) {
  const page = await browser.context.newPage();
  page.on('pageerror', (error) => browser.errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') browser.errors.push(message.text());
  });
  await page.goto(`chrome-extension://${browser.id}/popup.html`);
  return page;
}

const stored = (browser) =>
  browser.worker.evaluate(async () => (await chrome.storage.local.get('signIn')).signIn);
const store = (browser, signIn) =>
  browser.worker.evaluate((value) => chrome.storage.local.set({ signIn: value }), signIn);

// Replaces Google's window with one that gives an unsigned ID token for `google`.
function fakeGoogle(browser, google) {
  return browser.worker.evaluate((google) => {
    chrome.identity.launchWebAuthFlow = async (details) => {
      const url = new URL(details.url);
      const part = (value) =>
        btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      const claims = { ...google, nonce: url.searchParams.get('nonce') };
      return `${url.searchParams.get('redirect_uri')}#id_token=${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.`;
    };
  }, google);
}

const now = () => Math.floor(Date.now() / 1000);

// Signs in a new User through the popup. Returns the popup, and a session for calling the API as
// that User.
async function signInThroughPopup(browser) {
  const google = account();
  await fakeGoogle(browser, google);
  const page = await openPopup(browser);
  await page.getByRole('button', { name: SIGN_IN }).click(WAIT);
  await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  const users = await usersOf(google);
  assert.equal(users.length, 1, 'the API has no User for the account');
  const userId = users[0][0];
  const session = { userId, accessToken: signJwt({ sub: userId, iat: now() - 60, exp: now() + 3600 }) };
  return { page, google, session };
}

const rows = (page) => page.getByRole('listitem');
const rowOf = (page, host) => rows(page).filter({ hasText: host });
const visible = (page, text) => page.getByText(text, { exact: false }).isVisible();

// Opens the popup and waits until the list, or "No Watches yet.", is shown.
async function openList(browser) {
  const page = await openPopup(browser);
  await page.getByText('Signed in as').waitFor(WAIT);
  await rows(page).first().or(page.getByText(NO_WATCHES)).waitFor(WAIT);
  return page;
}

async function hostsShown(page) {
  return Promise.all((await rows(page).all()).map(async (row) => new URL(await row.getByRole('link').getAttribute('href')).host));
}

const buttonsOf = async (row) =>
  (await row.getByRole('button').allInnerTexts()).map((text) => text.trim());

async function confirmDelete(row) {
  await row.getByRole('button', { name: 'Delete' }).click(WAIT);
  await row.getByText('Delete?').waitFor(WAIT);
  await row.getByRole('button', { name: 'Yes' }).click(WAIT);
}

// Replaces fetch in the service worker: `how` is 'down' (a network failure) or a status for every
// API call. `restore` puts the real fetch back.
const breakApi = (browser, how) =>
  browser.worker.evaluate((how) => {
    self.realFetch ??= globalThis.fetch;
    globalThis.fetch = async () => {
      if (how === 'down') throw new TypeError('Failed to fetch');
      return new Response('{}', { status: how });
    };
  }, how);
const restoreApi = (browser) =>
  browser.worker.evaluate(() => {
    if (self.realFetch) globalThis.fetch = self.realFetch;
  });

// Watches --------------------------------------------------------------------------------------

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });
const listWatches = async (session) => {
  const response = await request('GET', '/watches', { headers: bearer(session) });
  assertStatus(response, 200, 'list');
  return response.body;
};
const deleteWatch = (session, id) => request('DELETE', `/watches/${id}`, { headers: bearer(session) });

let counter = 0;
const addressOf = (name) => `https://${name}.example.com/item/${(counter += 1)}?colour=blue`;

// A page on which the selector matches nothing, so the first Check gives a reason and no value.
let emptyPage;

// Creates a Watch through the API, waits for its first Check to end, then sets `assignments`.
async function newWatch(session, address, assignments) {
  emptyPage ??= await setPage(html('<p>nothing to see</p>'));
  const response = await request('POST', '/watches', {
    body: { pageAddress: emptyPage.address, selector: '#t', alternativeSelectors: [] },
    headers: bearer(session),
  });
  assertStatus(response, 201, 'create watch');
  const { id } = response.body;
  await waitFor(`Watch ${id} to get the reason of its first Check`, async () => {
    if ((await watchRow(id)).failure_reason !== null) return true;
    await sleep(200);
    return false;
  }, 90_000);
  await sql(`update watches set page_address = ${literal(address)}, ${assignments} where id = ${literal(id)}`);
  return id;
}

const ago = (minutes) => `created_at = now() - interval '${minutes} minutes'`;
const value = (text) => (text === null ? 'observed_value = null' : `observed_value = ${literal(text)}`);

// Its page-check job is due in a day, so that the scheduler leaves it alone.
async function active(session, address, { observed = '£19.99', minutes = 10 } = {}) {
  const id = await newWatch(session, address, `status = 'active', failure_reason = null, ${value(observed)},
    baseline = ${literal(observed)}, confirmed_at = now() - interval '3 hours', ${ago(minutes)}`);
  await setDue(id, `now() + interval '1 day'`);
  return id;
}
const pending = (session, address, { reason = null, observed = null, minutes = 10 } = {}) =>
  newWatch(session, address, `failure_reason = ${reason === null ? 'null' : literal(reason)}, ${value(observed)},
    ${ago(minutes)}`);
const broken = (session, address, { reason = 'page_gone', observed = '£19.99', minutes = 10 } = {}) =>
  newWatch(session, address, `status = 'broken', failure_reason = ${reason === null ? 'null' : literal(reason)},
    ${value(observed)}, baseline = ${literal(observed ?? 'x')}, confirmed_at = now() - interval '3 hours',
    ${ago(minutes)}`);

const addChange = (id, oldValue, newValue, at) =>
  sql(`insert into changes (watch_id, old_value, new_value, created_at)
    values (${literal(id)}, ${literal(oldValue)}, ${literal(newValue)}, ${literal(at)})`);

// The reason codes, and the reason sentence of each in the Broken email, from the API's own code.
async function emailReasons() {
  const script = `
    const { FAILURE_REASONS } = await import('/app/dist/watches/failure-reason.js');
    const { brokenEmail } = await import('/app/dist/alerts/broken-email.js');
    const reasons = {};
    for (const code of FAILURE_REASONS) {
      const { text } = brokenEmail({ to: 'a@example.com', pageAddress: 'https://a.example.com/', failureReason: code, lastValue: 'v' });
      reasons[code] = text.match(/^Reason: (.*)$/m)[1];
    }
    console.log(JSON.stringify(reasons));`;
  const { stdout } = await composeOk(['exec', '-T', 'api', 'node', '--input-type=module', '-e', script]);
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

const capitalised = (text) => text[0].toUpperCase() + text.slice(1);

// Tests ----------------------------------------------------------------------------------------

test('[R1][R2][R3][R11][R14] the popup lists the User\'s own Watches, newest first, with link, status, value and last Change', async () => {
  const browser = await launch();
  // The worker's own console, in case Playwright does not report it.
  await browser.worker.evaluate(() => {
    self.logged = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level];
      console[level] = (...args) => {
        self.logged.push(args.map(String).join(' '));
        original.apply(console, args);
      };
    }
  });
  const { page: first, session } = await signInThroughPopup(browser);
  await first.getByText(NO_WATCHES).waitFor(WAIT);
  assert.equal(await rows(first).count(), 0);

  const other = await signIn();
  const older = addressOf('shop-older');
  const newer = addressOf('shop-newer');
  const theirs = addressOf('shop-theirs');
  const [olderId] = await Promise.all([
    active(session, older, { observed: '£19.99', minutes: 30 }),
    active(session, newer, { observed: '42 in stock', minutes: 10 }),
    active(other, theirs, { minutes: 5 }),
  ]);
  await addChange(olderId, '£30.00', '£24.99', '2026-12-04T09:00:00Z');
  await addChange(olderId, '£24.99', '£19.99', '2026-12-05T14:03:00Z');

  const page = await openList(browser);
  assert.deepEqual(await hostsShown(page), [new URL(newer).host, new URL(older).host]);
  assert.equal(await visible(page, 'shop-theirs'), false, 'another User\'s Watch is shown');
  assert.equal(await visible(page, NO_WATCHES), false);

  const row = rowOf(page, 'shop-older.example.com');
  const link = row.getByRole('link');
  assert.match(await link.innerText(), /shop-older\.example\.com/);
  assert.equal(await link.getAttribute('href'), older);
  assert.equal(await link.getAttribute('title'), older);
  const text = await row.innerText();
  assert.match(text, /Watching/);
  assert.match(text, /Value: £19\.99/);
  // The newest Change, in Tokyo time (14:03 UTC is 23:03 there).
  assert.match(text, /Last change: £24\.99 → £19\.99 · 5 Dec 2026, 23:03/);
  assert.doesNotMatch(text, /No changes yet/);

  const second = await rowOf(page, 'shop-newer.example.com').innerText();
  assert.match(second, /Watching/);
  assert.match(second, /Value: 42 in stock/);
  assert.match(second, /No changes yet/);
  assert.doesNotMatch(second, /Last change/);

  // The link opens the full address in a new tab.
  await browser.context.route('https://*.example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>the shop</p>' }));
  const [opened] = await Promise.all([browser.context.waitForEvent('page', WAIT), link.click()]);
  await opened.waitForLoadState();
  assert.equal(opened.url(), older);
  assert.equal(page.url(), `chrome-extension://${browser.id}/popup.html`);

  const tokens = await stored(browser);
  const logs = [...browser.logged, ...browser.errors, ...(await browser.worker.evaluate(() => self.logged))].join('\n');
  for (const [name, secret] of Object.entries({
    'access token': tokens.accessToken,
    'refresh token': tokens.refreshToken,
    'value': '£19.99',
    'old value': '£24.99',
    'other value': '42 in stock',
  })) {
    assert.ok(!logs.includes(secret), `the extension logged the ${name}`);
  }
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R11] signed out, the popup shows no list', async () => {
  const browser = await launch();
  const page = await openPopup(browser);
  await page.getByRole('button', { name: SIGN_IN }).waitFor(WAIT);
  await sleep(1000);
  assert.equal(await rows(page).count(), 0);
  assert.equal(await visible(page, NO_WATCHES), false);
  assert.equal(await page.getByRole('list').isVisible(), false);
  // Signing in, in the same popup, shows the list.
  await fakeGoogle(browser, account());
  await page.getByRole('button', { name: SIGN_IN }).click(WAIT);
  await page.getByText(NO_WATCHES).waitFor(WAIT);
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R4] Delete then No keeps the Watch; Delete then Yes removes the row and the Watch', async () => {
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const keep = addressOf('shop-keep');
  const gone = addressOf('shop-gone');
  const [keepId, goneId] = await Promise.all([
    active(session, keep, { minutes: 20 }),
    active(session, gone, { minutes: 10 }),
  ]);

  const page = await openList(browser);
  const row = rowOf(page, 'shop-gone.example.com');
  await row.getByRole('button', { name: 'Delete' }).click(WAIT);
  await row.getByText('Delete?').waitFor(WAIT);
  assert.deepEqual(await buttonsOf(row), ['Yes', 'No']);
  await row.getByRole('button', { name: 'No' }).click(WAIT);
  await row.getByRole('button', { name: 'Delete' }).waitFor(WAIT);
  assert.equal(await row.getByText('Delete?').count(), 0);
  assert.deepEqual((await listWatches(session)).map((watch) => watch.id), [goneId, keepId]);

  await confirmDelete(row);
  await row.waitFor({ state: 'detached', ...WAIT });
  assert.deepEqual(await hostsShown(page), [new URL(keep).host]);
  assert.deepEqual((await listWatches(session)).map((watch) => watch.id), [keepId]);
  assert.equal(await visible(page, UNREACHABLE), false);

  // It stays gone in a new popup, and deleting the last one leaves "No Watches yet."
  const again = await openList(browser);
  assert.deepEqual(await hostsShown(again), [new URL(keep).host]);
  await confirmDelete(rowOf(again, 'shop-keep.example.com'));
  await again.getByText(NO_WATCHES).waitFor(WAIT);
  assert.deepEqual(await listWatches(session), []);
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R5] a Delete answering 404 removes the row with no message', async () => {
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const id = await active(session, addressOf('shop-elsewhere'));
  const page = await openList(browser);
  const row = rowOf(page, 'shop-elsewhere.example.com');
  await row.waitFor(WAIT);
  // Deleted elsewhere while the popup is open.
  assertStatus(await deleteWatch(session, id), 204, 'delete through the API');
  await confirmDelete(row);
  await row.waitFor({ state: 'detached', ...WAIT });
  await page.getByText(NO_WATCHES).waitFor(WAIT);
  await sleep(500);
  assert.equal(await visible(page, UNREACHABLE), false);
  assert.equal(await visible(page, ENDED), false);
  assert.ok(await visible(page, 'Signed in as'));
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R6][R7][R8] Broken and Pending Watches show the reason sentence of the Broken email, for every code', async () => {
  const reasons = await emailReasons();
  assert.equal(Object.keys(reasons).length, 7, `expected 7 reason codes: ${Object.keys(reasons)}`);
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const [brokenId, pendingId] = await Promise.all([
    broken(session, addressOf('shop-broken'), { minutes: 20 }),
    pending(session, addressOf('shop-pending'), { reason: 'page_gone', minutes: 10 }),
  ]);

  for (const [code, sentence] of Object.entries(reasons)) {
    await sql(`update watches set failure_reason = ${literal(code)} where id in (${literal(brokenId)}, ${literal(pendingId)})`);
    const page = await openList(browser);
    const brokenText = await rowOf(page, 'shop-broken.example.com').innerText();
    assert.ok(brokenText.includes(`Stopped: ${sentence}. ${ADVICE}`), `${code}: the Broken row says\n${brokenText}`);

    const pendingRow = rowOf(page, 'shop-pending.example.com');
    const pendingText = await pendingRow.innerText();
    assert.match(pendingText, /Waiting for confirmation/);
    assert.ok(pendingText.includes(`${capitalised(sentence)}.`), `${code}: the Pending row says\n${pendingText}`);
    assert.ok(!pendingText.includes(ADVICE), `${code}: the Pending row gives the advice`);
    assert.ok(!pendingText.includes('Stopped'), `${code}: the Pending row says Stopped`);
    assert.deepEqual(await buttonsOf(pendingRow), ['Delete']);
    await page.close();
  }
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R6][R7] a Pending Watch with no reason waits for confirmation; a Broken one with a missing or unknown reason says "Stopped." and the advice', async () => {
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const [, , unknownId] = await Promise.all([
    pending(session, addressOf('shop-waiting'), { observed: '19.99 EUR', minutes: 30 }),
    broken(session, addressOf('shop-noreason'), { reason: null, minutes: 20 }),
    broken(session, addressOf('shop-unknown'), { reason: 'page_gone', minutes: 10 }),
  ]);
  // The API knows no other code: a newer one is imitated in the answer the extension reads.
  await browser.worker.evaluate((id) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      if (new URL(input instanceof Request ? input.url : input).pathname !== '/watches') return response;
      const watches = (await response.json()).map((watch) =>
        (watch.id === id ? { ...watch, failureReason: 'a_reason_from_the_future' } : watch));
      return new Response(JSON.stringify(watches), { status: response.status, headers: response.headers });
    };
  }, unknownId);

  const page = await openList(browser);
  const waiting = rowOf(page, 'shop-waiting.example.com');
  const waitingText = await waiting.innerText();
  assert.match(waitingText, /Waiting for confirmation/);
  assert.match(waitingText, /Value: 19\.99 EUR/);
  assert.ok(!waitingText.includes('Stopped') && !waitingText.includes(ADVICE), waitingText);
  assert.deepEqual(await buttonsOf(waiting), ['Delete']);

  for (const host of ['shop-noreason.example.com', 'shop-unknown.example.com']) {
    const text = await rowOf(page, host).innerText();
    assert.ok(text.includes(`Stopped. ${ADVICE}`), `${host} says\n${text}`);
    assert.ok(!text.includes('Stopped:'), `${host} says\n${text}`);
    assert.ok(!text.includes('a_reason_from_the_future') && !text.includes('undefined'), `${host} says\n${text}`);
  }
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R9][R10] page text is shown as plain text, and a long value is one line cut off, with the full text on hover', async () => {
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const markup = '<img src=x onerror="window.pwned=1"><b>bold</b>';
  const script = '<script>window.pwned=2</script>';
  const long = `Long value ${'with many words in it '.repeat(30)}end`;
  const [markupId] = await Promise.all([
    active(session, addressOf('shop-markup'), { observed: markup, minutes: 20 }),
    active(session, addressOf('shop-long'), { observed: long, minutes: 10 }),
  ]);
  await addChange(markupId, script, markup, '2026-12-05T14:03:00Z');

  const page = await openList(browser);
  const row = rowOf(page, 'shop-markup.example.com');
  const text = await row.innerText();
  assert.ok(text.includes(`Value: ${markup}`), text);
  assert.ok(text.includes(`Last change: ${script} → ${markup}`), text);
  assert.equal(await page.locator('li img, li b, li script').count(), 0, 'page text was read as HTML');
  await sleep(500);
  assert.equal(await page.evaluate(() => window.pwned), undefined, 'page text was run');

  const shown = rowOf(page, 'shop-long.example.com').locator(`[title="${long}"]`);
  assert.equal(await shown.count(), 1, 'no element has the full value on hover');
  const box = await shown.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      text: element.textContent,
      overflow: style.textOverflow,
      wraps: style.whiteSpace,
      cut: element.scrollWidth > element.clientWidth,
      height: element.getBoundingClientRect().height,
      line: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5,
    };
  });
  assert.ok(box.text.includes(long), 'the full value is not in the row');
  assert.equal(box.overflow, 'ellipsis');
  assert.equal(box.wraps, 'nowrap');
  assert.ok(box.cut, 'the long value is not cut off');
  assert.ok(box.height < box.line * 2, `the value takes more than one line: ${JSON.stringify(box)}`);
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

// A signed-in popup whose refresh token is refused, with an access token the API refuses but that
// does not look expired, so only the list or the delete finds out.
async function endSignIn(browser, userId) {
  await store(browser, {
    ...(await stored(browser)),
    accessToken: signJwt({ sub: userId, iat: now(), exp: now() + 600 }, { secret: 'x'.repeat(40) }),
    refreshToken: 'not-a-refresh-token',
  });
}

test('[R12] a sign-in that ends while the list loads or a Watch is deleted shows the "ended" message and no list', async () => {
  const browser = await launch();
  const { session } = await signInThroughPopup(browser);
  const id = await active(session, addressOf('shop-ended'));

  // While deleting.
  const page = await openList(browser);
  const row = rowOf(page, 'shop-ended.example.com');
  await row.waitFor(WAIT);
  await endSignIn(browser, session.userId);
  await confirmDelete(row);
  await page.getByText(ENDED).waitFor(WAIT);
  await page.getByRole('button', { name: SIGN_IN }).waitFor(WAIT);
  assert.equal(await rows(page).count(), 0);
  assert.equal(await visible(page, NO_WATCHES), false);
  assert.equal(await visible(page, 'Signed in as'), false);
  assert.equal(await stored(browser), undefined);
  assert.ok(await watchRow(id), 'the Watch was deleted');

  // While loading.
  const { session: again } = await signInThroughPopup(browser);
  await active(again, addressOf('shop-ended-again'));
  const before = await openList(browser);
  await rowOf(before, 'shop-ended-again.example.com').waitFor(WAIT);
  await before.close();
  await endSignIn(browser, again.userId);
  const loading = await openPopup(browser);
  await loading.getByText(ENDED).waitFor(WAIT);
  await loading.getByRole('button', { name: SIGN_IN }).waitFor(WAIT);
  assert.equal(await rows(loading).count(), 0);
  assert.equal(await visible(loading, NO_WATCHES), false);
  assert.equal(await visible(loading, 'Signed in as'), false);
  await browser.close();
});

test('[R12] with the API down or answering 5xx, the popup says it cannot reach Peekaboo, and a failed Delete keeps the row', async () => {
  const browser = await launch();
  const { google, session } = await signInThroughPopup(browser);
  const id = await active(session, addressOf('shop-kept'));

  // While loading.
  for (const how of [503, 'down']) {
    await breakApi(browser, how);
    try {
      const page = await openPopup(browser);
      await page.getByText(UNREACHABLE).waitFor(WAIT);
      assert.ok(await visible(page, `Signed in as ${google.email}`), `${how}: the sign-in is not shown`);
      assert.equal(await rows(page).count(), 0, `${how}: a list is shown`);
      assert.equal(await visible(page, NO_WATCHES), false, `${how}: "No Watches yet." is shown`);
      await page.close();
    } finally {
      await restoreApi(browser);
    }
  }

  // While deleting.
  for (const how of [500, 'down']) {
    const page = await openList(browser);
    const row = rowOf(page, 'shop-kept.example.com');
    await row.waitFor(WAIT);
    await breakApi(browser, how);
    try {
      await confirmDelete(row);
      await page.getByText(UNREACHABLE).waitFor(WAIT);
    } finally {
      await restoreApi(browser);
    }
    assert.ok(await row.isVisible(), `${how}: the row was removed`);
    assert.ok(await row.getByRole('button', { name: 'Delete' }).isVisible(), `${how}: the row cannot be deleted again`);
    assert.ok(await visible(page, `Signed in as ${google.email}`));
    assert.deepEqual((await listWatches(session)).map((watch) => watch.id), [id]);
    await page.close();
  }
  assert.ok(await stored(browser), 'the sign-in was wiped');
  await browser.close();
});

test('[R13] the background answers listWatches and deleteWatch as agreed', async () => {
  const browser = await launch();
  const { page, session } = await signInThroughPopup(browser);
  const id = await active(session, addressOf('shop-messages'));
  const send = (message) => page.evaluate((message) => chrome.runtime.sendMessage(message), message);

  assert.deepEqual(await send({ type: 'listWatches' }), { watches: await listWatches(session) });
  assert.deepEqual(await send({ type: 'deleteWatch', id }), { ok: true });
  assert.deepEqual(await listWatches(session), []);
  // Already gone: a 404.
  assert.deepEqual(await send({ type: 'deleteWatch', id }), { ok: true });
  assert.deepEqual(await send({ type: 'listWatches' }), { watches: [] });

  await breakApi(browser, 'down');
  try {
    assert.deepEqual(await send({ type: 'listWatches' }), { problem: 'unreachable' });
    assert.deepEqual(await send({ type: 'deleteWatch', id }), { problem: 'unreachable' });
  } finally {
    await restoreApi(browser);
  }
  await endSignIn(browser, session.userId);
  assert.deepEqual(await send({ type: 'listWatches' }), { problem: 'ended' });
  assert.deepEqual(await send({ type: 'deleteWatch', id }), { problem: 'ended' });
  await browser.close();
});

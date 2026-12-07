// Creating and confirming a Watch from the picked element, in the extension's bar (ticket #29).
// A copy of the real extension (with `<all_urls>` host access, as in
// tests/55-extension-picking.test.mjs) runs in Playwright's Chromium, against the Compose stack with
// the fake shop (tests/compose.fake-shop.yaml) and test mode sign-in. The real worker reads the
// page. The browser and the worker see the shop at the same address, http://fake-shop:8080/…:
// Chromium maps that host and port to the shop's published port (--host-resolver-rules).
//
// The copy's extension/config.js is replaced by one that takes everything from the shipped file
// and sets POLL_INTERVAL_MS to 1000 and CHECK_TIME_LIMIT_MS to 20000. The bar's parts are those of
// the picker (`[data-part="bar"]`, `[data-part="message"]`), plus `[data-part="warning"]`.
//
// R1  After a pick the bar offers Watch this, Pick again and Cancel. Watch this creates a Pending
//     Watch from the pick (POST /watches with pageAddress, selector and alternativeSelectors), and
//     the bar says "Checking the page…" with Cancel.                                       (AC1)
// R2  The bar asks for the Watch every POLL_INTERVAL_MS; after CHECK_TIME_LIMIT_MS, counted from the
//     create, with no value it deletes the Watch and says "This took too long. Try again." with
//     Try again and Cancel. The shipped values are 2000 and 60000 ms.                      (AC2)
// R3  The value the worker read is shown, as The service sees: “<value>” with Confirm and
//     Discard. Confirm makes the Watch Active with that value as its Baseline, and the bar says
//     Watching “<value>”. You'll get an email when it changes. with Done; Done closes the bar and
//     ends picking, and the Watch stays Active.                                            (AC3)
// R4  A value that differs from the picked text (whitespace collapsed and trimmed on both sides)
//     adds "This is not what you picked: check before confirming."; Confirm is still allowed. (AC3)
// R5  Discard deletes the Watch and returns to picking.                                    (AC3)
// R6  Cancel, Esc, reloading, leaving the page or closing the tab while the Watch is Pending deletes
//     it. Done never deletes the Active Watch.                                             (AC3)
// R7  A confirm, or a poll, finding the Watch gone says "This Watch no longer exists. Try again."
//     with Try again and Cancel.                                                           (AC3)
// R8  Refusals of the create show their message with Try again and Cancel, and create no Watch:
//     address_not_allowed, watch_limit_reached, creation_rate_limited, invalid_input, and a 500
//     with reason first_check_not_queued. Any other 5xx, or no API, says "Can't reach Peekaboo,
//     try again".                                                                          (AC4)
// R9  A first Check with a failure reason: the Watch is deleted and the bar shows the reason's
//     sentence (as in the popup and the Broken email), with Try again and Cancel.          (AC4)
// R10 Sign-in ended says "Your sign-in has ended, please sign in again" with Cancel only. A poll
//     that cannot reach the API keeps polling until the time limit, then says "Can't reach
//     Peekaboo, try again".                                                                (AC4)
// R11 Try again creates a new Watch from the same pick.
// R12 Values are shown as text, never as HTML, cut to 80 characters with "…". No page value,
//     selector or token is logged.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import { chromium } from 'playwright';
import { account, assertStatus, byUser, request, signJwt, usersOf } from './auth-helpers.mjs';
import {
  cleanup, composeOk, path, sleep, sql, waitFor, waitForHealth,
} from './helpers.mjs';
import {
  closeQueueClient, html, setPage, startFirstCheckStack, startWorker, watchRow, withShop,
} from './first-check-helpers.mjs';

const SIGN_IN = 'Sign in with Google';
const PICK = 'Pick an element';
const PROMPT = 'Click the part you want to watch · Esc to cancel';
const CHECKING = 'Checking the page…';
const WARNING = 'This is not what you picked: check before confirming.';
const GONE = 'This Watch no longer exists. Try again.';
const TOO_LONG = 'This took too long. Try again.';
const ENDED = 'Your sign-in has ended, please sign in again';
const UNREACHABLE = "Can't reach Peekaboo, try again";
const NOT_FOUND = 'The element you picked was not found; the item may be sold out, or the page redesigned.';
const REFUSALS = {
  address_not_allowed: "Peekaboo can't watch pages at this address.",
  watch_limit_reached: 'You have 20 Watches waiting or active. Delete one to add another.',
  creation_rate_limited: "You've created 10 Watches in the last hour. Try again later.",
  first_check_not_queued: "Peekaboo couldn't start checking this page. Try again.",
  invalid_input: "Peekaboo can't watch this part. Pick another.",
};
const sees = (value) => `The service sees: “${value}”`;
const watching = (value) => `Watching “${value}”. You'll get an email when it changes.`;
const PICKED_BUTTONS = ['Watch this', 'Pick again', 'Cancel'];
const RETRY_BUTTONS = ['Try again', 'Cancel'];

// The test copy's timings.
const POLL_MS = 1000;
const LIMIT_MS = 20_000;
const WAIT = { timeout: 20_000 };
// Long enough for a value, the time limit, or a browser read by the worker.
const LONG = { timeout: LIMIT_MS + 20_000 };

const temporary = [];
const browsers = new Set();
let extension;
let localServer;
let localBase;
// The signed-in browser most tests share, and the API session of its User.
let shared;
let session;

// The shop -------------------------------------------------------------------------------------

const MARKUP = '<img src=x onerror="window.pwned=1"><b>bold</b>';
const LONG_VALUE = `${MARKUP}${'x'.repeat(100)}`;
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const shopPage = (price = '£19.99', { withPrice = true } = {}) => html(`
  <h1 id="title">Blue running shoes</h1>
  <div id="product">${withPrice ? `<span class="price">
    ${price}
  </span>` : ''}</div>
  <p id="markup">${escape(LONG_VALUE)}</p>`);

// A new page on the fake shop. Returns its address, as both the browser and the worker see it.
async function newPage(price, options) {
  const page = await setPage(shopPage(price, options));
  return page;
}

// A page at 127.0.0.1, served by this test: the API refuses that address.
function serveLocal() {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(shopPage());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// The browser ----------------------------------------------------------------------------------

// A copy of the extension with `<all_urls>` host access, and shorter timings: its config.js takes
// everything from the shipped one (renamed shipped-config.js) and sets the two timings.
function extensionCopy() {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-extension-copy-'));
  temporary.push(directory);
  cpSync(path('extension'), directory, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  manifest.host_permissions = [...(manifest.host_permissions ?? []), '<all_urls>'];
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
  renameSync(join(directory, 'config.js'), join(directory, 'shipped-config.js'));
  writeFileSync(join(directory, 'config.js'), `export * from './shipped-config.js';
export const POLL_INTERVAL_MS = ${POLL_MS};
export const CHECK_TIME_LIMIT_MS = ${LIMIT_MS};
`);
  return directory;
}

// Records every request the background makes, as { method, path, at }, and answers some of them
// itself: self.stubs holds { method, path, status, body }.
const instrument = (worker) => worker.evaluate(() => {
  if (self.requests) return;
  self.requests = [];
  self.stubs = [];
  const original = self.fetch.bind(self);
  self.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    self.requests.push({ method, path: url.pathname, at: Date.now() });
    const stub = self.stubs.find((each) => each.method === method && each.path === url.pathname);
    if (stub) {
      return new Response(JSON.stringify(stub.body), { status: stub.status, headers: { 'content-type': 'application/json' } });
    }
    return original(input, init);
  };
});

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'peekaboo-extension-'));
  temporary.push(profile);
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--host-resolver-rules=MAP fake-shop:8080 127.0.0.1:8081',
    ],
  });
  const errors = [];
  const logged = [];
  context.on('weberror', (error) => errors.push(String(error.error())));
  context.on('console', (message) => logged.push(message.text()));
  let worker = context.serviceWorkers()[0];
  try {
    worker ??= await context.waitForEvent('serviceworker', WAIT);
    await worker.evaluate(() => {
      self.logged = [];
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const original = console[level];
        console[level] = (...args) => {
          self.logged.push(args.map(String).join(' '));
          original.apply(console, args);
        };
      }
    });
    await instrument(worker);
  } catch (error) {
    await context.close();
    throw error;
  }
  const browser = {
    context,
    worker,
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

const watchErrors = (browser, page) => {
  page.on('pageerror', (error) => browser.errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') browser.errors.push(message.text());
  });
};

async function openPopup(browser, tab) {
  await tab?.bringToFront();
  const [popup] = await Promise.all([
    browser.context.waitForEvent('page', WAIT),
    browser.worker.evaluate(() =>
      chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup' })),
  ]);
  watchErrors(browser, popup);
  await popup.waitForLoadState();
  return popup;
}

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

async function signInThrough(browser, popup) {
  const google = account();
  await fakeGoogle(browser, google);
  await popup.getByRole('button', { name: SIGN_IN }).click(WAIT);
  await popup.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  const users = await usersOf(google);
  assert.equal(users.length, 1, 'the API has no User for the account');
  const userId = users[0][0];
  return { userId, accessToken: signJwt({ sub: userId, iat: now() - 60, exp: now() + 3600 }) };
}

async function newBrowser() {
  const browser = await launch();
  const popup = await openPopup(browser);
  const signedIn = await signInThrough(browser, popup);
  await popup.close();
  return { browser, session: signedIn };
}

async function openShop(browser, address) {
  const shop = await browser.context.newPage();
  watchErrors(browser, shop);
  await shop.goto(address);
  return shop;
}

const tabIdOf = (browser, shop) =>
  browser.worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, shop.url());

async function startPicking(browser, shop) {
  const popup = await openPopup(browser, shop);
  const closed = popup.waitForEvent('close', WAIT);
  await popup.getByRole('button', { name: PICK }).click(WAIT).catch((error) => {
    if (!popup.isClosed()) throw error;
  });
  await closed;
  await shop.getByText(PROMPT).waitFor(WAIT);
}

// The bar --------------------------------------------------------------------------------------

const bar = (shop) => shop.evaluate(() => {
  const hosts = document.querySelectorAll('#peekaboo-picker');
  const root = hosts[0]?.shadowRoot;
  const part = (name) => root?.querySelector(`[data-part="${name}"]`) ?? null;
  const warning = part('warning');
  return {
    hosts: hosts.length,
    message: part('message')?.textContent ?? null,
    warning: warning && !warning.hidden && getComputedStyle(warning).display !== 'none' ? warning.textContent : '',
    buttons: [...(part('bar')?.querySelectorAll('button') ?? [])].map((button) => button.textContent.trim()),
    tags: [...(root?.querySelectorAll('*') ?? [])].map((element) => element.localName),
  };
});

// Waits until the bar's message is `text` and, when given, its buttons are `buttons`.
async function says(shop, text, buttons, wait = WAIT) {
  try {
    await shop.waitForFunction(({ text, buttons }) => {
      const root = document.querySelector('#peekaboo-picker')?.shadowRoot;
      if (root?.querySelector('[data-part="message"]')?.textContent !== text) return false;
      if (!buttons) return true;
      const shown = [...root.querySelector('[data-part="bar"]').querySelectorAll('button')].map((button) => button.textContent.trim());
      return JSON.stringify(shown) === JSON.stringify(buttons);
    }, { text, buttons }, wait);
  } catch {
    assert.fail(`the bar does not say ${JSON.stringify(text)} with ${JSON.stringify(buttons)}: ${JSON.stringify(await bar(shop).catch(() => null))}`);
  }
}

const press = (shop, name) => shop.getByRole('button', { name, exact: true }).click(WAIT);

async function centreOf(shop, css) {
  const box = await shop.locator(css).boundingBox();
  assert.ok(box, `${css} is not shown`);
  return [box.x + box.width / 2, box.y + box.height / 2];
}
const clickOn = async (shop, css) => shop.mouse.click(...(await centreOf(shop, css)));

// Starts picking on `shop` and picks the price.
async function pickPrice(browser, shop, picked = '£19.99') {
  await startPicking(browser, shop);
  await clickOn(shop, '.price');
  await says(shop, `Picked: “${picked}”`, PICKED_BUTTONS);
}

const storedPick = (browser, tabId) =>
  browser.worker.evaluate(async (key) => (await chrome.storage.session.get(key))[key] ?? null, `pick:${tabId}`);

const pickerGone = (shop, how) =>
  waitFor(`the picker to be removed ${how}`, async () => (await bar(shop)).hosts === 0, 10_000);

// The API, as the User ------------------------------------------------------------------------

const bearer = (of) => ({ authorization: `Bearer ${of.accessToken}` });

async function listWatches(of = session) {
  const response = await request('GET', '/watches', { headers: bearer(of) });
  assertStatus(response, 200, 'list');
  return response.body;
}

const watchIds = async (of = session) => (await listWatches(of)).map((watch) => watch.id);

async function noWatches(how, of = session) {
  await waitFor(`no Watch ${how}`, async () => (await listWatches(of)).length === 0, 10_000);
}

// The Watch the background created: the newest POST /watches answered with an id.
async function onlyWatch(of = session) {
  const watches = await listWatches(of);
  assert.equal(watches.length, 1, `expected one Watch: ${JSON.stringify(watches)}`);
  return watches[0];
}

const requestsOf = (browser) => browser.worker.evaluate(() => self.requests);
const stub = (browser, stubs) => browser.worker.evaluate((stubs) => { self.stubs = stubs; }, stubs);

async function allLogged(browser) {
  return [...browser.logged, ...browser.errors, ...(await browser.worker.evaluate(() => self.logged))].join('\n');
}

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const resetUser = async (of) => {
  await sql(`delete from watch_creations where ${byUser(of.userId)}`);
  await sql(`delete from watches where ${byUser(of.userId)}`);
};

// Setup ----------------------------------------------------------------------------------------

before(async () => {
  extension = extensionCopy();
  localServer = await serveLocal();
  localBase = `http://127.0.0.1:${localServer.address().port}`;
  await startFirstCheckStack();
  await setPage('', { path: 'favicon.ico', contentType: 'image/x-icon' });
  ({ browser: shared, session } = await newBrowser());
});
beforeEach(async () => {
  // Each test starts with no Watch, and with the hourly creation count unspent.
  if (session) await resetUser(session);
  if (shared) await stub(shared, []);
});
after(async () => {
  for (const browser of browsers) await browser.context.close().catch(() => {});
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  localServer?.close();
  closeQueueClient();
  await cleanup();
});

// Tests ----------------------------------------------------------------------------------------

test('[R2] the shipped poll interval is 2000 ms and the time limit 60000 ms', async () => {
  // Loaded as an .mjs copy, so that Node reads it as a module without a warning.
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-config-'));
  temporary.push(directory);
  const copy = join(directory, 'config.mjs');
  cpSync(path('extension', 'config.js'), copy);
  const config = await import(pathToFileURL(copy).href);
  assert.equal(config.POLL_INTERVAL_MS, 2000);
  assert.equal(config.CHECK_TIME_LIMIT_MS, 60000);
});

test('[R1][R3][R6][R12] Watch this creates a Pending Watch, the value read is shown, Confirm makes it Active, and Done closes the bar', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  const tabId = await tabIdOf(shared, shop);
  await pickPrice(shared, shop);
  const pick = await storedPick(shared, tabId);
  assert.equal(pick?.pageAddress, page.address);
  assert.deepEqual(await listWatches(), [], 'a Watch exists before Watch this');

  // [R1]
  await press(shop, 'Watch this');
  await says(shop, CHECKING, ['Cancel']);
  const watch = await waitFor('the Watch to be created', async () => (await listWatches())[0], 10_000);
  assert.equal(watch.status, 'pending');
  assert.equal(watch.pageAddress, page.address);
  const row = await watchRow(watch.id);
  assert.equal(row.selector, pick.selector);
  assert.deepEqual(row.alternative_selectors, pick.alternatives);

  // [R3] The value the worker read.
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  assert.equal((await bar(shop)).warning, '', 'a value equal to the picked text shows the warning');
  assert.equal((await onlyWatch()).status, 'pending');

  await press(shop, 'Confirm');
  await says(shop, watching('£19.99'), ['Done']);
  const confirmed = await onlyWatch();
  assert.equal(confirmed.id, watch.id);
  assert.equal(confirmed.status, 'active');
  assert.equal((await watchRow(watch.id)).baseline, '£19.99');

  // [R6] Done ends picking, and the Watch stays Active.
  await press(shop, 'Done');
  await pickerGone(shop, 'after Done');
  await waitFor('no stored pick after Done', async () => (await storedPick(shared, tabId)) === null, 10_000);
  await sleep(1500);
  assert.deepEqual((await listWatches()).map(({ id, status }) => ({ id, status })), [{ id: watch.id, status: 'active' }]);
  assert.ok(!(await requestsOf(shared)).some((made) => made.method === 'DELETE'), 'a delete was sent');

  // [R12] Nothing logged.
  const { accessToken } = await shared.worker.evaluate(async () => (await chrome.storage.local.get('signIn')).signIn);
  const logs = await allLogged(shared);
  assert.ok(!logs.includes('19.99'), 'the value was logged');
  assert.ok(!logs.includes(pick.selector), 'the selector was logged');
  assert.ok(!logs.includes(accessToken), 'the access token was logged');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R4] a value that differs from the picked text shows the warning, and can still be confirmed', async () => {
  const page = await newPage('£19.99');
  const shop = await openShop(shared, page.address);
  await pickPrice(shared, shop);
  // The shop changes the price after the browser loaded the page.
  await setPage(shopPage('£17.49'), { path: page.path });

  await press(shop, 'Watch this');
  await says(shop, sees('£17.49'), ['Confirm', 'Discard'], LONG);
  assert.equal((await bar(shop)).warning, WARNING);
  await press(shop, 'Confirm');
  await says(shop, watching('£17.49'), ['Done']);
  const watch = await onlyWatch();
  assert.equal(watch.status, 'active');
  assert.equal((await watchRow(watch.id)).baseline, '£17.49');
  await press(shop, 'Done');
  await pickerGone(shop, 'after Done');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R5] Discard deletes the Watch and returns to picking', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  const tabId = await tabIdOf(shared, shop);
  await pickPrice(shared, shop);
  await press(shop, 'Watch this');
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  assert.equal((await listWatches()).length, 1);

  await press(shop, 'Discard');
  await says(shop, PROMPT, ['Cancel']);
  await noWatches('after Discard');
  await waitFor('no stored pick after Discard', async () => (await storedPick(shared, tabId)) === null, 10_000);
  // Picking goes on.
  await clickOn(shop, '#title');
  await says(shop, 'Picked: “Blue running shoes”', PICKED_BUTTONS);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

// Cancel while checking is in the last test, which holds the first Check back.
test('[R6] Esc, reloading, leaving the page and closing the tab delete the Pending Watch', async () => {
  const page = await newPage();
  for (const how of ['Esc', 'reloading', 'leaving the page', 'closing the tab']) {
    const shop = await openShop(shared, page.address);
    await pickPrice(shared, shop);
    await press(shop, 'Watch this');
    await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
    assert.equal((await listWatches()).length, 1, `${how}: no Watch was created`);

    if (how === 'Esc') await shop.keyboard.press('Escape');
    if (how === 'reloading') await shop.reload();
    if (how === 'leaving the page') await shop.goto(`${localBase}/elsewhere`);
    if (how === 'closing the tab') await shop.close();
    if (how === 'Esc' || how === 'reloading') await pickerGone(shop, `after ${how}`);
    await noWatches(`after ${how}`);
    if (!shop.isClosed()) await shop.close();
  }
  assert.deepEqual(shared.errors, []);
});

test('[R4][R12] values are shown as text, never as HTML, cut to 80 characters', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  await startPicking(shared, shop);
  await clickOn(shop, '#markup');
  await says(shop, `Picked: “${LONG_VALUE.slice(0, 80)}…”`, PICKED_BUTTONS);
  await press(shop, 'Watch this');
  await says(shop, sees(`${LONG_VALUE.slice(0, 80)}…`), ['Confirm', 'Discard'], LONG);
  const state = await bar(shop);
  assert.equal(state.warning, '', 'the same value shows the warning');
  assert.ok(!state.tags.includes('img') && !state.tags.includes('b'), `the value was read as HTML: ${state.tags}`);
  await press(shop, 'Confirm');
  await says(shop, watching(`${LONG_VALUE.slice(0, 80)}…`), ['Done']);
  await sleep(500);
  assert.equal(await shop.evaluate(() => window.pwned), undefined, 'the value was run');
  assert.equal((await watchRow((await onlyWatch()).id)).baseline, LONG_VALUE);
  assert.ok(!(await allLogged(shared)).includes('bold'), 'the value was logged');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R9][R11] a first Check that finds no element deletes the Watch and gives the reason; Try again creates a new Watch from the same pick', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  const tabId = await tabIdOf(shared, shop);
  await pickPrice(shared, shop);
  const pick = await storedPick(shared, tabId);
  // The price is gone by the time the worker reads the page.
  await setPage(shopPage('£19.99', { withPrice: false }), { path: page.path });

  await press(shop, 'Watch this');
  await says(shop, NOT_FOUND, RETRY_BUTTONS, LONG);
  await noWatches('after a failure reason');
  const [created] = (await requestsOf(shared)).filter((made) => made.method === 'POST' && made.path === '/watches').slice(-1);
  assert.ok(created, 'no create was sent');
  assert.ok((await requestsOf(shared)).some((made) => made.method === 'DELETE' && made.at >= created.at), 'no delete was sent');

  // [R11] The price is back: Try again watches the same pick.
  await setPage(shopPage('£19.99'), { path: page.path });
  await press(shop, 'Try again');
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  const watch = await onlyWatch();
  const row = await watchRow(watch.id);
  assert.equal(row.page_address, pick.pageAddress);
  assert.equal(row.selector, pick.selector);
  assert.deepEqual(await storedPick(shared, tabId), pick);
  await press(shop, 'Confirm');
  await says(shop, watching('£19.99'), ['Done']);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R7][R11] a Confirm that finds the Watch gone says so, and Try again starts over', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  await pickPrice(shared, shop);
  await press(shop, 'Watch this');
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  const first = await onlyWatch();
  assertStatus(await request('DELETE', `/watches/${first.id}`, { headers: bearer(session) }), 204, 'delete');

  await press(shop, 'Confirm');
  await says(shop, GONE, RETRY_BUTTONS);
  await press(shop, 'Try again');
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  const second = await onlyWatch();
  assert.notEqual(second.id, first.id);
  await press(shop, 'Confirm');
  await says(shop, watching('£19.99'), ['Done']);
  assert.equal((await onlyWatch()).status, 'active');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R8][R11] refusals of the create show their message, create no Watch, and Try again tries again', async () => {
  const seedWatches = (count) =>
    sql(`insert into watches (user_id, page_address, selector, alternative_selectors, status)
         select ${literal(session.userId)}, 'http://fake-shop:8080/seed', '#t', '{}', 'pending'
         from generate_series(1, ${count})`);
  const seedLog = (count) =>
    sql(`insert into watch_creations (user_id, watch_id, created_at)
         select ${literal(session.userId)}, gen_random_uuid(), now() from generate_series(1, ${count})`);
  const page = await newPage();

  // address_not_allowed: a page at 127.0.0.1.
  let shop = await openShop(shared, `${localBase}/shop`);
  await pickPrice(shared, shop);
  await press(shop, 'Watch this');
  await says(shop, REFUSALS.address_not_allowed, RETRY_BUTTONS);
  assert.deepEqual(await listWatches(), []);
  await shop.close();

  shop = await openShop(shared, page.address);
  const tabId = await tabIdOf(shared, shop);
  await pickPrice(shared, shop);

  // watch_limit_reached.
  await seedWatches(20);
  await press(shop, 'Watch this');
  await says(shop, REFUSALS.watch_limit_reached, RETRY_BUTTONS);
  assert.equal((await listWatches()).length, 20);
  await resetUser(session);

  // creation_rate_limited, then Try again once the count is spent.
  await seedLog(10);
  await press(shop, 'Try again');
  await says(shop, REFUSALS.creation_rate_limited, RETRY_BUTTONS);
  assert.deepEqual(await listWatches(), []);
  await resetUser(session);

  // invalid_input: the server refuses the stored selector.
  const pick = await storedPick(shared, tabId);
  await shared.worker.evaluate(({ key, pick }) => chrome.storage.session.set({ [key]: pick }),
    { key: `pick:${tabId}`, pick: { ...pick, selector: 'div:nth-child(' } });
  await press(shop, 'Try again');
  await says(shop, REFUSALS.invalid_input, RETRY_BUTTONS);
  assert.deepEqual(await listWatches(), []);
  await shared.worker.evaluate(({ key, pick }) => chrome.storage.session.set({ [key]: pick }), { key: `pick:${tabId}`, pick });

  // first_check_not_queued, as the API answers it (tests/20-failure-reasons.test.mjs).
  await stub(shared, [{
    method: 'POST', path: '/watches', status: 500,
    body: { reason: 'first_check_not_queued', message: 'The first Check could not be queued. Try again.' },
  }]);
  await press(shop, 'Try again');
  await says(shop, REFUSALS.first_check_not_queued, RETRY_BUTTONS);

  // Any other 5xx is "can't reach".
  await stub(shared, [{ method: 'POST', path: '/watches', status: 500, body: { message: 'Internal server error' } }]);
  await press(shop, 'Try again');
  await says(shop, UNREACHABLE, RETRY_BUTTONS);
  await stub(shared, [{ method: 'POST', path: '/watches', status: 503, body: { reason: 'first_check_not_queued' } }]);
  await press(shop, 'Try again');
  await says(shop, UNREACHABLE, RETRY_BUTTONS);
  assert.deepEqual(await listWatches(), []);

  // [R11] Try again creates the Watch once nothing refuses it.
  await stub(shared, []);
  await press(shop, 'Try again');
  await says(shop, sees('£19.99'), ['Confirm', 'Discard'], LONG);
  assert.equal((await onlyWatch()).status, 'pending');
  await press(shop, 'Discard');
  await says(shop, PROMPT, ['Cancel']);
  await noWatches('after Discard');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R10] an ended sign-in says so, with Cancel only', async () => {
  const { browser, session: own } = await newBrowser();
  const page = await newPage();
  const shop = await openShop(browser, page.address);
  await pickPrice(browser, shop);
  // The access token has expired and the refresh token is refused.
  await browser.worker.evaluate(async ({ accessToken }) => {
    const { signIn } = await chrome.storage.local.get('signIn');
    await chrome.storage.local.set({ signIn: { ...signIn, accessToken, refreshToken: 'no-longer-valid' } });
  }, { accessToken: signJwt({ sub: own.userId, iat: now() - 7200, exp: now() - 3600 }) });

  await press(shop, 'Watch this');
  await says(shop, ENDED, ['Cancel']);
  assert.deepEqual(await listWatches(own), []);
  await press(shop, 'Cancel');
  await pickerGone(shop, 'after Cancel');
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

// Last: it stops the worker and the API for a while.
test('[R1][R2][R6][R7][R10][R11] without a first Check: polling at the interval, the time limit, Cancel while checking, a Watch gone while polling, and no API', async () => {
  const page = await newPage();
  const shop = await openShop(shared, page.address);
  const tabId = await tabIdOf(shared, shop);
  await pickPrice(shared, shop);
  await composeOk(['stop', 'worker'], { files: withShop() });
  try {
    // [R2] Polls at the interval, then gives up at the limit and deletes the Watch.
    const began = Date.now();
    await press(shop, 'Watch this');
    await says(shop, CHECKING, ['Cancel']);
    const watch = await waitFor('the Watch to be created', async () => (await listWatches())[0], 10_000);
    assert.equal(watch.status, 'pending');
    await says(shop, TOO_LONG, RETRY_BUTTONS, LONG);
    const waited = Date.now() - began;
    assert.ok(waited >= LIMIT_MS - 1000 && waited <= LIMIT_MS + 8000, `gave up after ${waited} ms`);
    await noWatches('after the time limit');
    const made = await requestsOf(shared);
    const polls = made.filter((each) => each.method === 'GET' && each.path === `/watches/${watch.id}`);
    const expected = LIMIT_MS / POLL_MS;
    assert.ok(polls.length >= expected * 0.7 && polls.length <= expected * 1.2, `${polls.length} polls in ${LIMIT_MS} ms`);
    const gaps = polls.slice(1).map((poll, at) => poll.at - polls[at].at).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    assert.ok(median >= POLL_MS * 0.8 && median <= POLL_MS * 1.5, `polls ${median} ms apart`);
    assert.ok(made.some((each) => each.method === 'DELETE' && each.path === `/watches/${watch.id}`), 'no delete was sent');

    // [R6] Cancel while checking deletes the Watch and ends picking.
    await press(shop, 'Try again');
    await says(shop, CHECKING, ['Cancel']);
    await waitFor('the Watch to be created', async () => (await listWatches()).length === 1, 10_000);
    await press(shop, 'Cancel');
    await pickerGone(shop, 'after Cancel');
    await noWatches('after Cancel while checking');
    await waitFor('no stored pick after Cancel', async () => (await storedPick(shared, tabId)) === null, 10_000);

    // [R7] The Watch deleted elsewhere while polling.
    await pickPrice(shared, shop);
    await press(shop, 'Watch this');
    await says(shop, CHECKING, ['Cancel']);
    const [gone] = await waitFor('the Watch to be created', async () => {
      const ids = await watchIds();
      return ids.length === 1 && ids;
    }, 10_000);
    assertStatus(await request('DELETE', `/watches/${gone}`, { headers: bearer(session) }), 204, 'delete');
    await says(shop, GONE, RETRY_BUTTONS);

    // [R10] The API goes away while polling: polling goes on until the limit.
    await press(shop, 'Try again');
    await says(shop, CHECKING, ['Cancel']);
    await waitFor('the Watch to be created', async () => (await listWatches()).length === 1, 10_000);
    await composeOk(['stop', 'api'], { files: withShop() });
    try {
      await sleep(POLL_MS * 3);
      assert.equal((await bar(shop)).message, CHECKING, 'polling stopped when the API went away');
      await says(shop, UNREACHABLE, RETRY_BUTTONS, LONG);
      // And a create that cannot reach the API.
      await press(shop, 'Try again');
      await says(shop, UNREACHABLE, RETRY_BUTTONS);
    } finally {
      await composeOk(['start', 'api'], { files: withShop() });
      await waitForHealth(200, 120_000);
    }
    // [R11] Try again works once the API is back.
    await resetUser(session);
    await press(shop, 'Try again');
    await says(shop, CHECKING, ['Cancel']);
    await waitFor('the Watch to be created', async () => (await listWatches()).length === 1, 10_000);
    await shop.keyboard.press('Escape');
    await pickerGone(shop, 'after Esc');
    await noWatches('after Esc while checking');
  } finally {
    await startWorker();
  }
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

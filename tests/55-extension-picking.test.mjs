// Picking an element of a page with the Chrome extension (ticket #28). A copy of the real unpacked
// extension runs in Playwright's Chromium, against the Compose stack in test mode (for sign-in,
// as in tests/53-extension-sign-in.test.mjs). The copy's manifest also has `<all_urls>` host
// access, because a test cannot click the toolbar icon that grants `activeTab`. The sample shop
// pages are served by this test. The popup is opened in its own popup window, so the shop's tab
// stays the active tab of the last focused normal window.
//
// R1  Signed in, the popup shows "Pick an element" above the Watch list; signed out, it does not.
// R2  "Pick an element" closes the popup and starts picking on the current tab: a bar says
//     "Click the part you want to watch · Esc to cancel" with a Cancel button.
// R3  The element under the pointer is outlined, the outline moves with the pointer, and follows
//     the element when the page scrolls.
// R4  While picking, the page receives no pointer events and no click: a link does not navigate
//     and a button's click handler does not run. Normal clicks come back after cancelling.
// R5  Clicking an element picks it: the background stores { pageAddress, selector, alternatives,
//     text } for the tab in chrome.storage.session (key `pick:<tabId>`); pageAddress is the tab's
//     address without the fragment; the selector matches exactly that element; text is the
//     element's visible text with whitespace collapsed and trimmed. The bar shows
//     Picked: “<text>” with Watch this, Pick again and Cancel, and the outline stays on the element.
//     { type: 'getPick', tabId } to the background answers { pick } (null when there is none).
// R6  Refused at the click, picking kept on: a photo or an iframe, "This part has no text to
//     watch. Pick another."; content in a shadow root, "This part can't be read. Pick another.";
//     over 2,000 characters, "This part has too much text to watch. Pick another." Exactly 2,000
//     is accepted.
// R7  Esc, Cancel, and reloading each remove the bar, cover and outline and keep no stored
//     result; leaving the page or closing the tab removes the stored result too.
// R8  Pick again removes the stored result and picks again.
// R9  The picked text is shown as text, never as HTML, cut to 80 characters with "…".
// R10 On a page where Chrome refuses the picker (chrome://), the popup says "Peekaboo can't pick
//     on this page".
// R11 Nothing is sent to the server: no Watch is created. Page text is not logged.
// R12 Starting again on a tab already picking carries on, with no second bar.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import {
  TEST_MODE, account, assertStatus, request, signJwt, usersOf,
} from './auth-helpers.mjs';
import {
  cleanup, composeOk, down, path, sleep, waitFor, waitForHealth, withSettings,
} from './helpers.mjs';

const SIGN_IN = 'Sign in with Google';
const NO_WATCHES = 'No Watches yet.';
const PICK = 'Pick an element';
const CANT_PICK = "Peekaboo can't pick on this page";
const PROMPT = 'Click the part you want to watch · Esc to cancel';
const NO_TEXT = 'This part has no text to watch. Pick another.';
const CANT_READ = "This part can't be read. Pick another.";
const TOO_MUCH = 'This part has too much text to watch. Pick another.';
const WAIT = { timeout: 20_000 };

const temporary = [];
const browsers = new Set();
let extension;
let shopServer;
let base;
// The signed-in browser most tests share, and the API session of its User.
let shared;
let session;

// The sample shop --------------------------------------------------------------------------------

const EXACTLY = '0123456789'.repeat(200);
const MARKUP = '<img src=x onerror="window.pwned=1"><b>bold</b>';
const PHOTO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="blue"/></svg>',
)}`;
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const SHOP = `<!DOCTYPE html>
<html><head><title>Sample shop</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  h1, p, div, a, button, img, iframe { margin: 4px 8px; }
  .clip { height: 1.4em; overflow: hidden; }
</style></head>
<body>
  <h1 id="title">Blue running shoes</h1>
  <div id="product"><span class="price">
    £19.99
  </span></div>
  <div id="size" style="white-space: pre">  Size

     42  </div>
  <a id="reviews" href="/elsewhere">Read the reviews</a>
  <button id="basket" type="button">Add to basket</button>
  <img id="photo" alt="A blue shoe" width="80" height="40" src="${PHOTO}">
  <iframe id="frame" srcdoc="<p>Inside the frame</p>" width="200" height="50"></iframe>
  <div id="shadow-host"></div>
  <p id="markup">${escape(MARKUP)}</p>
  <p id="long" class="clip">${'a'.repeat(2001)}</p>
  <p id="exactly" class="clip">${EXACTLY}</p>
  <div style="height: 3000px"></div>
  <script>
    window.counts = { basket: 0, priceOver: 0 };
    for (const type of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'mousemove', 'pointermove', 'mouseover']) {
      window.counts[type] = 0;
      document.addEventListener(type, () => { window.counts[type] += 1; });
    }
    document.getElementById('basket').addEventListener('click', () => { window.counts.basket += 1; });
    document.querySelector('.price').addEventListener('mouseover', () => { window.counts.priceOver += 1; });
    document.getElementById('shadow-host').attachShadow({ mode: 'open' }).innerHTML =
      '<span class="in-shadow">Only 3 left</span>';
  </script>
</body></html>`;

function serveShop() {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(new URL(req.url, 'http://x').pathname === '/shop' ? SHOP : '<p>Elsewhere</p>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// The browser ----------------------------------------------------------------------------------

// A copy of the extension whose manifest also has host access to every page (decision 1).
function extensionCopy() {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-extension-copy-'));
  temporary.push(directory);
  cpSync(path('extension'), directory, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  manifest.host_permissions = [...(manifest.host_permissions ?? []), '<all_urls>'];
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return directory;
}

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'peekaboo-extension-'));
  temporary.push(profile);
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const errors = [];
  const logged = [];
  context.on('weberror', (error) => errors.push(String(error.error())));
  context.on('console', (message) => logged.push(message.text()));
  let worker = context.serviceWorkers()[0];
  try {
    worker ??= await context.waitForEvent('serviceworker', WAIT);
    // The worker's own console, in case Playwright does not report it.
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

// Brings `tab` to the front, then opens the popup in its own popup window.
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

// Signs in a new User through `popup`, and returns a session for calling the API as that User.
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

async function newShop(browser, address = `${base}/shop`) {
  const shop = await browser.context.newPage();
  watchErrors(browser, shop);
  await shop.goto(address);
  return shop;
}

const tabIdOf = (browser, shop) =>
  browser.worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, shop.url());

// Opens the popup over `shop`, clicks "Pick an element" and waits for the popup to close.
async function startPicking(browser, shop) {
  const popup = await openPopup(browser, shop);
  const closed = popup.waitForEvent('close', WAIT);
  await popup.getByRole('button', { name: PICK }).click(WAIT).catch((error) => {
    if (!popup.isClosed()) throw error;
  });
  await closed;
  await shop.getByText(PROMPT).waitFor(WAIT);
}

// The picker -----------------------------------------------------------------------------------

// The picker's parts: its host `#peekaboo-picker`, and in its open shadow root the parts
// `[data-part="cover"]`, `[data-part="outline"]`, `[data-part="bar"]` and the bar's
// `[data-part="message"]`.
const picker = (shop) => shop.evaluate(() => {
  const hosts = document.querySelectorAll('#peekaboo-picker');
  const root = hosts[0]?.shadowRoot;
  const part = (name) => root?.querySelector(`[data-part="${name}"]`) ?? null;
  const shown = (element) => {
    if (!element) return false;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
  };
  return {
    hosts: hosts.length,
    cover: shown(part('cover')),
    outline: shown(part('outline')),
    bar: shown(part('bar')),
    message: part('message')?.textContent ?? null,
    buttons: [...(part('bar')?.querySelectorAll('button') ?? [])].map((button) => button.textContent.trim()),
    tags: [...(root?.querySelectorAll('*') ?? [])].map((element) => element.localName),
  };
});

// Waits until the bar's message is `text`.
async function message(shop, text) {
  try {
    await shop.waitForFunction((text) =>
      document.querySelector('#peekaboo-picker')?.shadowRoot?.querySelector('[data-part="message"]')?.textContent === text,
    text, WAIT);
  } catch {
    assert.fail(`the bar does not say ${JSON.stringify(text)}: ${JSON.stringify(await picker(shop))}`);
  }
}

// Waits until the outline is shown exactly over the element `css`.
async function outlined(shop, css) {
  try {
    await shop.waitForFunction((css) => {
      const outline = document.querySelector('#peekaboo-picker')?.shadowRoot?.querySelector('[data-part="outline"]');
      const target = document.querySelector(css);
      if (!outline || !target) return false;
      const style = getComputedStyle(outline);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const a = outline.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      return ['x', 'y', 'width', 'height'].every((key) => Math.abs(a[key] - b[key]) <= 2);
    }, css, WAIT);
  } catch {
    assert.fail(`the outline is not over ${css}`);
  }
}

async function centreOf(shop, css) {
  const box = await shop.locator(css).boundingBox();
  assert.ok(box, `${css} is not shown`);
  return [box.x + box.width / 2, box.y + box.height / 2];
}
const hover = async (shop, css) => shop.mouse.move(...(await centreOf(shop, css)));
const clickOn = async (shop, css) => shop.mouse.click(...(await centreOf(shop, css)));

const storedPick = (browser, tabId) =>
  browser.worker.evaluate(async (key) => (await chrome.storage.session.get(key))[key] ?? null, `pick:${tabId}`);

async function noStoredPick(browser, tabId, what) {
  await waitFor(`no stored result ${what}`, async () => (await storedPick(browser, tabId)) === null, 10_000);
}

const counts = (shop) => shop.evaluate(() => window.counts);
const noPointerEvents = (counted) =>
  Object.fromEntries(Object.entries(counted).filter(([key]) => key !== 'basket' && key !== 'priceOver'));

const listWatches = async () => {
  const response = await request('GET', '/watches', { headers: { authorization: `Bearer ${session.accessToken}` } });
  assertStatus(response, 200, 'list');
  return response.body;
};

// Setup ----------------------------------------------------------------------------------------

before(async () => {
  extension = extensionCopy();
  shopServer = await serveShop();
  base = `http://127.0.0.1:${shopServer.address().port}`;
  await down();
  await withSettings('api', TEST_MODE, async (files) => {
    await composeOk(['up', '--build', '-d'], { files });
    await waitForHealth(200, 300_000);
  });
  shared = await launch();
  const popup = await openPopup(shared);
  session = await signInThrough(shared, popup);
  await popup.close();
});
after(async () => {
  for (const browser of browsers) await browser.context.close().catch(() => {});
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  shopServer?.close();
  await cleanup();
});

// Tests ----------------------------------------------------------------------------------------

test('[R1] "Pick an element" is shown above the Watch list only when signed in', async () => {
  const browser = await launch();
  const popup = await openPopup(browser);
  await popup.getByRole('button', { name: SIGN_IN }).waitFor(WAIT);
  await sleep(1000);
  assert.equal(await popup.getByRole('button', { name: PICK }).count(), 0, 'shown when signed out');

  await signInThrough(browser, popup);
  const pick = popup.getByRole('button', { name: PICK });
  await pick.waitFor(WAIT);
  await popup.getByText(NO_WATCHES).waitFor(WAIT);
  assert.ok(await pick.evaluate((button, text) => {
    const empty = [...document.querySelectorAll('p')].find((p) => p.textContent === text);
    return Boolean(button.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, NO_WATCHES), '"Pick an element" is not above the Watch list');

  // A new popup, already signed in.
  const again = await openPopup(browser);
  await again.getByRole('button', { name: PICK }).waitFor(WAIT);
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R2][R3][R4][R5][R11] hovering outlines the element, clicking picks it without the page noticing, and the pick is stored for the tab', async () => {
  const shop = await newShop(shared, `${base}/shop?colour=blue#details`);
  const tabId = await tabIdOf(shared, shop);
  assert.ok(tabId, 'the shop tab was not found');
  assert.equal(await storedPick(shared, tabId), null);

  await startPicking(shared, shop);
  let state = await picker(shop);
  assert.equal(state.hosts, 1);
  assert.ok(state.bar && state.cover, `the bar or cover is not shown: ${JSON.stringify(state)}`);
  assert.equal(state.message, PROMPT);
  assert.deepEqual(state.buttons, ['Cancel']);

  // [R3] The outline follows the pointer, and the element when the page scrolls.
  await hover(shop, '.price');
  await outlined(shop, '.price');
  await hover(shop, '#title');
  await outlined(shop, '#title');
  await hover(shop, '.price');
  await outlined(shop, '.price');
  await shop.evaluate(() => window.scrollBy(0, 20));
  await outlined(shop, '.price');
  await shop.evaluate(() => window.scrollTo(0, 0));
  await outlined(shop, '.price');

  // [R5] Picking the price.
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  state = await picker(shop);
  assert.deepEqual(state.buttons, ['Watch this', 'Pick again', 'Cancel']);
  await outlined(shop, '.price');
  // The outline stays on the picked element.
  await hover(shop, '#title');
  await sleep(300);
  await outlined(shop, '.price');

  const pick = await storedPick(shared, tabId);
  assert.ok(pick, 'no pick is stored for the tab');
  assert.deepEqual(Object.keys(pick).sort(), ['alternatives', 'pageAddress', 'selector', 'text']);
  assert.equal(pick.pageAddress, `${base}/shop?colour=blue`);
  assert.equal(pick.text, '£19.99');
  assert.ok(Array.isArray(pick.alternatives), 'alternatives is not a list');
  assert.ok(await shop.evaluate(({ selector, alternatives }) => [selector, ...alternatives].every((css) => {
    const found = document.querySelectorAll(css);
    return found.length === 1 && found[0] === document.querySelector('#product .price');
  }), pick), `the selectors do not match exactly the price: ${JSON.stringify(pick)}`);

  // The background answers getPick for the tab.
  const popup = await openPopup(shared);
  const send = (message) => popup.evaluate((message) => chrome.runtime.sendMessage(message), message);
  assert.deepEqual(await send({ type: 'getPick', tabId }), { pick });
  assert.deepEqual(await send({ type: 'getPick', tabId: tabId + 100000 }), { pick: null });
  await popup.close();

  // [R4] The page saw no pointer event and no click.
  const counted = await counts(shop);
  assert.equal(counted.priceOver, 0, 'the price saw the pointer');
  assert.ok(Object.values(noPointerEvents(counted)).every((count) => count === 0), `the page saw pointer events: ${JSON.stringify(counted)}`);

  // [R11] Nothing reached the server, and the page text was not logged.
  assert.deepEqual(await listWatches(), []);
  const logs = [...shared.logged, ...shared.errors, ...(await shared.worker.evaluate(() => self.logged))].join('\n');
  assert.ok(!logs.includes('19.99'), 'the page text was logged');
  assert.ok(!logs.includes(pick.selector), 'the selector was logged');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R4][R7] a link and a button do nothing while picking, and work again after Cancel', async () => {
  const shop = await newShop(shared);
  const address = shop.url();
  await startPicking(shared, shop);

  await clickOn(shop, '#basket');
  await message(shop, 'Picked: “Add to basket”');
  await shop.getByRole('button', { name: 'Pick again' }).click(WAIT);
  await message(shop, PROMPT);
  await clickOn(shop, '#reviews');
  await message(shop, 'Picked: “Read the reviews”');
  await sleep(1000);
  assert.equal(shop.url(), address, 'the link was followed');
  const counted = await counts(shop);
  assert.equal(counted.basket, 0, 'the button\'s click handler ran');
  assert.ok(Object.values(noPointerEvents(counted)).every((count) => count === 0), `the page saw pointer events: ${JSON.stringify(counted)}`);

  // Cancel restores normal clicks.
  const tabId = await tabIdOf(shared, shop);
  await shop.getByRole('button', { name: 'Cancel' }).click(WAIT);
  await waitFor('the picker to be removed', async () => (await picker(shop)).hosts === 0, 10_000);
  await noStoredPick(shared, tabId, 'after Cancel');
  await clickOn(shop, '#basket');
  await waitFor('the button to work again', async () => (await counts(shop)).basket === 1, 10_000);
  assert.ok((await counts(shop)).click >= 1, 'the page saw no click');
  await Promise.all([shop.waitForURL(`${base}/elsewhere`, WAIT), clickOn(shop, '#reviews')]);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R6] a photo, an iframe, shadow content and too much text are refused, and picking goes on', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);

  for (const [css, refusal] of [
    ['#photo', NO_TEXT],
    ['#frame', NO_TEXT],
    ['.in-shadow', CANT_READ],
    ['#long', TOO_MUCH],
  ]) {
    await hover(shop, '#title');
    await outlined(shop, '#title');
    await clickOn(shop, css);
    await message(shop, refusal);
    const state = await picker(shop);
    assert.equal(state.hosts, 1, `${css}: the picker was removed`);
    assert.deepEqual(state.buttons, ['Cancel'], `${css}: ${JSON.stringify(state)}`);
    assert.equal(await storedPick(shared, tabId), null, `${css}: a pick was stored`);
  }

  // Picking goes on: hovering outlines, and exactly 2,000 characters are accepted.
  await hover(shop, '#exactly');
  await outlined(shop, '#exactly');
  await clickOn(shop, '#exactly');
  await message(shop, `Picked: “${EXACTLY.slice(0, 80)}…”`);
  const pick = await storedPick(shared, tabId);
  assert.equal(pick?.text, EXACTLY);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R5][R9] the picked text is collapsed, trimmed and shown as text, never as HTML', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);

  await clickOn(shop, '#size');
  await message(shop, 'Picked: “Size 42”');
  assert.equal((await storedPick(shared, tabId))?.text, 'Size 42');

  await shop.getByRole('button', { name: 'Pick again' }).click(WAIT);
  await message(shop, PROMPT);
  await clickOn(shop, '#markup');
  await message(shop, `Picked: “${MARKUP}”`);
  assert.equal((await storedPick(shared, tabId))?.text, MARKUP);
  const state = await picker(shop);
  assert.ok(!state.tags.includes('img') && !state.tags.includes('b'), `the text was read as HTML: ${state.tags}`);
  await sleep(500);
  assert.equal(await shop.evaluate(() => window.pwned), undefined, 'the text was run');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R8] Pick again removes the stored result and picks again', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  assert.equal((await storedPick(shared, tabId))?.text, '£19.99');

  await shop.getByRole('button', { name: 'Pick again' }).click(WAIT);
  await message(shop, PROMPT);
  await noStoredPick(shared, tabId, 'after Pick again');
  assert.equal((await picker(shop)).hosts, 1);
  await hover(shop, '#title');
  await outlined(shop, '#title');
  await clickOn(shop, '#title');
  await message(shop, 'Picked: “Blue running shoes”');
  const pick = await storedPick(shared, tabId);
  assert.equal(pick?.text, 'Blue running shoes');
  assert.ok(await shop.evaluate((css) => document.querySelector(css) === document.querySelector('#title'), pick.selector));
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R7] Esc and reloading end picking and keep nothing; leaving the page or closing the tab removes the result', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  const pickPrice = async () => {
    await startPicking(shared, shop);
    await clickOn(shop, '.price');
    await message(shop, 'Picked: “£19.99”');
    assert.ok(await storedPick(shared, tabId), 'no pick was stored');
  };
  const ended = async (how) => {
    await waitFor(`the picker to be removed after ${how}`, async () => (await picker(shop)).hosts === 0, 10_000);
    await noStoredPick(shared, tabId, `after ${how}`);
    const before = (await counts(shop)).basket;
    await clickOn(shop, '#basket');
    await waitFor(`the button to work after ${how}`, async () => (await counts(shop)).basket === before + 1, 10_000);
  };

  // Esc, while picking and after a pick.
  await startPicking(shared, shop);
  await shop.keyboard.press('Escape');
  await ended('Esc while picking');
  await pickPrice();
  await shop.keyboard.press('Escape');
  await ended('Esc after a pick');

  // Reloading.
  await pickPrice();
  await shop.reload();
  await ended('reloading');

  // Leaving the page.
  await pickPrice();
  await shop.goto(`${base}/elsewhere`);
  await noStoredPick(shared, tabId, 'after leaving the page');

  // Closing the tab.
  await shop.goto(`${base}/shop`);
  await pickPrice();
  await shop.close();
  await noStoredPick(shared, tabId, 'after closing the tab');
  assert.deepEqual(await listWatches(), []);
  assert.deepEqual(shared.errors, []);
});

test('[R12] starting again on a tab already picking carries on with one bar', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);
  await startPicking(shared, shop);
  let state = await picker(shop);
  assert.equal(state.hosts, 1);
  assert.equal(state.message, PROMPT);
  await hover(shop, '.price');
  await outlined(shop, '.price');

  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  const pick = await storedPick(shared, tabId);
  const popup = await openPopup(shared, shop);
  await popup.getByRole('button', { name: PICK }).click(WAIT).catch((error) => {
    if (!popup.isClosed()) throw error;
  });
  await sleep(1000);
  state = await picker(shop);
  assert.equal(state.hosts, 1);
  assert.equal(state.message, 'Picked: “£19.99”');
  assert.deepEqual(await storedPick(shared, tabId), pick);
  assert.equal(shop.url(), `${base}/shop`);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R10] on a page Chrome does not let the picker run, the popup says so', async () => {
  const tab = await shared.context.newPage();
  await tab.goto('chrome://version');
  const popup = await openPopup(shared, tab);
  await popup.getByRole('button', { name: PICK }).click(WAIT);
  await popup.getByText(CANT_PICK).waitFor(WAIT);
  assert.equal(popup.isClosed(), false);
  assert.ok(await popup.getByText('Signed in as').isVisible());
  await popup.close();
  await tab.close();
});

// Added in round 2 (after the freeze): the page changing its own address keeps the pick.
test('[R7] a page changing its own address (pushState, replaceState) keeps the pick and the bar; reloading still clears both', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  const pick = await storedPick(shared, tabId);
  assert.equal(pick?.pageAddress, `${base}/shop`);

  for (const how of ['pushState', 'replaceState']) {
    await shop.evaluate((how) => history[how]({}, '', `/shop?variant=${how}`), how);
    await sleep(1000);
    assert.equal(shop.url(), `${base}/shop?variant=${how}`);
    assert.deepEqual(await storedPick(shared, tabId), pick, `${how}: the stored pick changed`);
    const state = await picker(shop);
    assert.equal(state.hosts, 1, `${how}: the picker was removed`);
    assert.equal(state.message, 'Picked: “£19.99”', `${how}: the bar changed`);
    await outlined(shop, '.price');
  }

  await shop.reload();
  await waitFor('the picker to be removed after reloading', async () => (await picker(shop)).hosts === 0, 10_000);
  await noStoredPick(shared, tabId, 'after reloading');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

// Added in round 3 (after the freeze): only a real page change or reload ends picking, and
// pageAddress is the tab's address at the click.
test('[R7] changing the #… part of the address or going Back within the page keeps the pick and the bar', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  const pick = await storedPick(shared, tabId);
  assert.ok(pick, 'no pick was stored');

  const kept = async (how) => {
    await sleep(1000);
    assert.deepEqual(await storedPick(shared, tabId), pick, `${how}: the stored pick changed`);
    const state = await picker(shop);
    assert.equal(state.hosts, 1, `${how}: the picker was removed`);
    assert.equal(state.message, 'Picked: “£19.99”', `${how}: the bar changed`);
  };
  await shop.evaluate(() => { location.hash = 'details'; });
  await shop.waitForURL(`${base}/shop#details`, WAIT);
  await kept('a #… change');
  await shop.evaluate(() => history.pushState({}, '', '/shop?step=2'));
  await shop.evaluate(() => history.back());
  await shop.waitForURL(`${base}/shop#details`, WAIT);
  await kept('Back within the page');

  // A real page change still ends picking.
  await shop.goto(`${base}/elsewhere`);
  await noStoredPick(shared, tabId, 'after leaving the page');
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

test('[R5] pageAddress is the tab\'s address at the click, after the page changed its own address', async () => {
  const shop = await newShop(shared);
  const tabId = await tabIdOf(shared, shop);
  await startPicking(shared, shop);
  await shop.evaluate(() => history.pushState({}, '', '/shop?x=1#frag'));
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  assert.equal((await storedPick(shared, tabId))?.pageAddress, `${base}/shop?x=1`);

  await shop.evaluate(() => history.pushState({}, '', '/p2'));
  await shop.getByRole('button', { name: 'Pick again' }).click(WAIT);
  await message(shop, PROMPT);
  await clickOn(shop, '.price');
  await message(shop, 'Picked: “£19.99”');
  assert.equal((await storedPick(shared, tabId))?.pageAddress, `${base}/p2`);
  assert.deepEqual(shared.errors, []);
  await shop.close();
});

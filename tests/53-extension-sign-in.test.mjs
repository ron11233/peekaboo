// Sign-in from the Chrome extension (ticket #26). The real unpacked extension runs in Playwright's
// Chromium, against the Compose stack in test mode. Google's window is replaced inside the
// extension's service worker: the test answers chrome.identity.launchWebAuthFlow with an ID token
// that the fake Google of test mode accepts. Real Google is checked only by hand.
//
// R1  The extension loads with no errors, and the popup offers "Sign in with Google" when signed
//     out.
// R2  The extension ID is fixed: the same in every browser profile.
// R3  Sign-in asks Google for an ID token (response_type=id_token, the configured client ID, a
//     nonce, the redirect address https://<id>.chromiumapp.org/); given one, the popup shows
//     "Signed in as <email>", and the tokens and the email are stored.
// R4  The sign-in survives a browser restart, with no new sign-in.
// R5  When the popup opens, an access token that has expired or expires within 30 s is renewed
//     through refresh; one that lasts longer is kept.
// R6  apiFetch renews an access token that expires within 30 s before the call, and on a 401
//     refreshes once and retries once.
// R7  A refused refresh (invalid or expired refresh token) wipes the stored sign-in, and the popup
//     says "Your sign-in has ended, please sign in again" and offers sign-in.
// R8  With the API down, or answering 5xx, the popup says "Can't reach Peekaboo, try again" and
//     the sign-in is kept.
// R9  An ID token with a wrong or missing nonce is refused: nothing is stored or sent to the API.
// R10 A cancelled Google window leaves the User signed out, with no message.
// R11 The fake Google accepts an unsigned JWT-shaped token, and still the plain JSON one.
// R12 Tokens are never logged by the extension.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import {
  TEST_MODE, account, assertNames, assertStatus, byUser, decodeJwt, encodePart, expireRows,
  idToken, postGoogle, refreshRowIds, signJwt, usersOf,
} from './auth-helpers.mjs';
import {
  cleanup, composeOk, down, path, sleep, waitForHealth, withSettings,
} from './helpers.mjs';

const EXTENSION = path('extension');
const SIGN_IN = 'Sign in with Google';
const ENDED = 'Your sign-in has ended, please sign in again';
const UNREACHABLE = "Can't reach Peekaboo, try again";
const WAIT = { timeout: 20_000 };

const profiles = [];
const browsers = new Set();
const newProfile = () => {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-extension-'));
  profiles.push(directory);
  return directory;
};

// Like startStack, with more time for the API to compile: on a busy machine it can take longer
// than the 90 s that startStack allows.
before(async () => {
  await down();
  await withSettings('api', TEST_MODE, async (files) => {
    await composeOk(['up', '--build', '-d'], { files });
    await waitForHealth(200, 300_000);
  });
});
after(async () => {
  for (const browser of browsers) await browser.context.close().catch(() => {});
  for (const directory of profiles) rmSync(directory, { recursive: true, force: true });
  await cleanup();
});

// Starts Chromium with the unpacked extension, in the given profile directory.
async function launch(profile = newProfile()) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  const errors = [];
  context.on('weberror', (error) => errors.push(String(error.error())));
  let worker = context.serviceWorkers()[0];
  try {
    worker ??= await context.waitForEvent('serviceworker', { timeout: 20_000 });
  } catch (error) {
    // Otherwise the open browser keeps the test run from ending.
    await context.close();
    throw error;
  }
  const id = new URL(worker.url()).host;
  const browser = {
    context,
    worker,
    id,
    errors,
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

// Replaces Google's window. `mode` is 'ok', 'wrong-nonce', 'no-nonce' or 'cancel'. The calls are
// kept in the worker, in self.googleCalls.
function fakeGoogle(browser, google, mode = 'ok') {
  return browser.worker.evaluate(
    ({ google, mode }) => {
      self.googleCalls = [];
      chrome.identity.launchWebAuthFlow = async (details) => {
        self.googleCalls.push(details);
        if (mode === 'cancel') throw new Error('The user did not approve access.');
        const url = new URL(details.url);
        const nonce = mode === 'wrong-nonce' ? 'not-the-nonce' : url.searchParams.get('nonce');
        const claims = mode === 'no-nonce' ? google : { ...google, nonce };
        const part = (value) =>
          btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        const token = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.`;
        return `${url.searchParams.get('redirect_uri')}#id_token=${token}`;
      };
    },
    { google, mode },
  );
}
const googleCalls = (browser) => browser.worker.evaluate(() => self.googleCalls);

// Clicks "Sign in with Google" in a new popup, and waits until the sign-in has ended: Google was
// asked, and the button is usable again or gone.
async function clickSignIn(browser, google, mode) {
  await fakeGoogle(browser, google, mode);
  const page = await openPopup(browser);
  const button = page.getByRole('button', { name: SIGN_IN });
  await button.click(WAIT);
  await page.waitForFunction(
    (name) => {
      const found = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(name));
      return !found || !found.disabled || found.offsetParent === null;
    },
    SIGN_IN,
    WAIT,
  );
  return page;
}

// Signs in through the popup, and returns the popup and the User ID.
async function signInThroughPopup(browser, google = account()) {
  const page = await clickSignIn(browser, google, 'ok');
  await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  const users = await usersOf(google);
  assert.equal(users.length, 1, 'the API has no User for the account');
  return { page, google, userId: users[0][0] };
}

const now = () => Math.floor(Date.now() / 1000);
// An access token the API accepts, ending in `seconds`.
const accessTokenEnding = (userId, seconds) =>
  signJwt({ sub: userId, iat: now() - 60, exp: now() + seconds });

async function assertSignedOut(page) {
  await page.getByRole('button', { name: SIGN_IN }).waitFor(WAIT);
  assert.equal(await page.getByText('Signed in as').count(), 0, 'the popup says signed in');
}

const visible = (page, text) => page.getByText(text).isVisible();

test('[R1] the extension loads with no errors and offers sign-in when signed out', async () => {
  const browser = await launch();
  assert.match(browser.worker.url(), /^chrome-extension:\/\/[a-p]{32}\//);
  const page = await openPopup(browser);
  await assertSignedOut(page);
  assert.equal(await visible(page, ENDED), false);
  assert.equal(await visible(page, UNREACHABLE), false);
  assert.equal(await stored(browser), undefined);
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R2] the extension ID is the same in every profile', async () => {
  const first = await launch();
  const second = await launch();
  assert.equal(first.id, second.id);
  await first.close();
  await second.close();
});

test('[R3][R12] signing in asks Google for an ID token, shows the email and stores the tokens', async () => {
  const browser = await launch();
  const logged = [];
  browser.context.on('console', (message) => logged.push(message.text()));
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

  const { page, google, userId } = await signInThroughPopup(browser);
  assert.equal(await page.getByRole('button', { name: SIGN_IN }).isVisible(), false);

  const [call] = await googleCalls(browser);
  const url = new URL(call.url);
  assert.equal(call.interactive, true);
  assert.equal(`${url.origin}${url.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('response_type'), 'id_token');
  assert.equal(url.searchParams.get('redirect_uri'), `https://${browser.id}.chromiumapp.org/`);
  assert.ok(url.searchParams.get('scope').split(' ').includes('openid'));
  assert.ok(url.searchParams.get('scope').split(' ').includes('email'));
  assert.ok(url.searchParams.get('nonce')?.length >= 16, 'no nonce, or a short one');
  const config = await page.evaluate(async () => ({ ...(await import(chrome.runtime.getURL('config.js'))) }));
  assert.ok(config.GOOGLE_CLIENT_ID, 'config.js has no GOOGLE_CLIENT_ID');
  assert.equal(url.searchParams.get('client_id'), config.GOOGLE_CLIENT_ID);

  const signIn = await stored(browser);
  assert.equal(signIn.email, google.email);
  assert.equal(decodeJwt(signIn.accessToken).payload.sub, userId);
  await assertNames(signIn.accessToken, userId);
  assert.equal((await refreshRowIds(userId)).length, 1);

  const logs = [...logged, ...(await browser.worker.evaluate(() => self.logged))].join('\n');
  for (const [name, token] of Object.entries({
    'access token': signIn.accessToken,
    'refresh token': signIn.refreshToken,
    'ID token': encodePart({ ...google, nonce: url.searchParams.get('nonce') }),
  })) {
    assert.ok(!logs.includes(token), `the extension logged the ${name}`);
  }
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R4][R2] the sign-in survives a browser restart, with no new sign-in', async () => {
  const profile = newProfile();
  const first = await launch(profile);
  const { google, userId } = await signInThroughPopup(first);
  const before = await stored(first);
  await first.close();

  const again = await launch(profile);
  assert.equal(again.id, first.id);
  const page = await openPopup(again);
  await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  assert.equal(await page.getByRole('button', { name: SIGN_IN }).isVisible(), false);
  assert.deepEqual(await stored(again), before);
  assert.equal((await refreshRowIds(userId)).length, 1, 'a new sign-in was made');
  await again.close();
});

test('[R5] opening the popup renews an access token that has expired or expires within 30 s', async () => {
  const browser = await launch();
  const { google, userId } = await signInThroughPopup(browser);
  for (const seconds of [-60, 20]) {
    const old = await stored(browser);
    const accessToken = accessTokenEnding(userId, seconds);
    await store(browser, { ...old, accessToken });
    const page = await openPopup(browser);
    await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
    // The popup may show the stored state first, then renew.
    const renewed = await (async () => {
      for (let i = 0; i < 40; i++) {
        const current = await stored(browser);
        if (current?.accessToken !== accessToken) return current;
        await sleep(250);
      }
      return stored(browser);
    })();
    assert.notEqual(renewed.accessToken, accessToken, `a token ending in ${seconds} s was not renewed`);
    assert.ok(decodeJwt(renewed.accessToken).payload.exp > now() + 600, 'the new token is not fresh');
    assert.equal(renewed.refreshToken, old.refreshToken);
    assert.equal(renewed.email, google.email);
    await assertNames(renewed.accessToken, userId);
    await page.close();
  }
  assert.deepEqual(browser.errors, []);
  await browser.close();
});

test('[R5] opening the popup keeps an access token that lasts longer than 30 s', async () => {
  const browser = await launch();
  const { google, userId } = await signInThroughPopup(browser);
  const accessToken = accessTokenEnding(userId, 300);
  await store(browser, { ...(await stored(browser)), accessToken });
  const page = await openPopup(browser);
  await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  await sleep(1500);
  assert.equal((await stored(browser)).accessToken, accessToken);
  await browser.close();
});

// Runs apiFetch('/test/me') in an extension page, counting the requests it makes. `refuse` lists
// the paths that get a 401 without reaching the API.
async function apiFetchMe(page, refuse = []) {
  return page.evaluate(async (refuse) => {
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      requests.push(path);
      if (refuse.includes(path)) return new Response('{}', { status: 401 });
      return realFetch(input, init);
    };
    try {
      const { apiFetch } = await import(chrome.runtime.getURL('auth.js'));
      const response = await apiFetch('/test/me');
      return { status: response.status, body: await response.text(), requests };
    } catch (error) {
      return { error: String(error), requests };
    } finally {
      globalThis.fetch = realFetch;
    }
  }, refuse);
}

test('[R6] apiFetch, on a 401, refreshes once, retries once and succeeds', async () => {
  const browser = await launch();
  const { page, userId } = await signInThroughPopup(browser);
  const old = await stored(browser);
  // Not expired by its own claim, but the API refuses it.
  const refused = signJwt({ sub: userId, iat: now(), exp: now() + 600 }, { secret: 'x'.repeat(40) });
  await store(browser, { ...old, accessToken: refused });

  const result = await apiFetchMe(page);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.ok(result.body.includes(userId));
  assert.deepEqual(result.requests, ['/test/me', '/auth/refresh', '/test/me']);
  const renewed = await stored(browser);
  assert.notEqual(renewed.accessToken, refused);
  assert.equal(renewed.refreshToken, old.refreshToken);
  await assertNames(renewed.accessToken, userId);
  await browser.close();
});

test('[R6] apiFetch retries only once when the API keeps answering 401', async () => {
  const browser = await launch();
  const { page } = await signInThroughPopup(browser);
  const result = await apiFetchMe(page, ['/test/me']);
  assert.equal(result.status, 401, JSON.stringify(result));
  assert.deepEqual(result.requests, ['/test/me', '/auth/refresh', '/test/me']);
  assert.ok(await stored(browser), 'the sign-in was wiped');
  await browser.close();
});

test('[R6] apiFetch renews an access token that expires within 30 s before the call, not one that lasts longer', async () => {
  const browser = await launch();
  const { page, userId } = await signInThroughPopup(browser);
  const old = await stored(browser);

  await store(browser, { ...old, accessToken: accessTokenEnding(userId, 20) });
  const soon = await apiFetchMe(page);
  assert.equal(soon.status, 200, JSON.stringify(soon));
  assert.deepEqual(soon.requests, ['/auth/refresh', '/test/me']);

  const lasting = accessTokenEnding(userId, 300);
  await store(browser, { ...old, accessToken: lasting });
  const later = await apiFetchMe(page);
  assert.equal(later.status, 200, JSON.stringify(later));
  assert.deepEqual(later.requests, ['/test/me']);
  assert.equal((await stored(browser)).accessToken, lasting);
  await browser.close();
});

test('[R7] an invalid or expired refresh token wipes the sign-in, and the popup asks to sign in again', async () => {
  const browser = await launch();
  for (const how of ['invalid', 'expired']) {
    const { userId } = await signInThroughPopup(browser);
    const old = await stored(browser);
    const refreshToken = how === 'invalid' ? 'not-a-refresh-token' : old.refreshToken;
    if (how === 'expired') await expireRows(byUser(userId));
    await store(browser, { ...old, refreshToken, accessToken: accessTokenEnding(userId, -60) });

    const page = await openPopup(browser);
    await page.getByText(ENDED).waitFor(WAIT);
    await assertSignedOut(page);
    assert.equal(await stored(browser), undefined, `the ${how} sign-in was kept`);
  }
  await browser.close();
});

test('[R7] apiFetch wipes the sign-in when the refresh is refused', async () => {
  const browser = await launch();
  const { page, userId } = await signInThroughPopup(browser);
  await store(browser, {
    ...(await stored(browser)),
    refreshToken: 'not-a-refresh-token',
    accessToken: accessTokenEnding(userId, -60),
  });
  const result = await apiFetchMe(page);
  assert.ok(result.error, `apiFetch did not fail: ${JSON.stringify(result)}`);
  assert.deepEqual(result.requests, ['/auth/refresh']);
  assert.equal(await stored(browser), undefined);
  await browser.close();
});

test('[R9] an ID token with a wrong or missing nonce is refused, and nothing is stored or sent', async () => {
  const browser = await launch();
  const nonces = [];
  for (const mode of ['wrong-nonce', 'no-nonce']) {
    const google = account();
    const page = await clickSignIn(browser, google, mode);
    const calls = await googleCalls(browser);
    assert.equal(calls.length, 1, `Google was not asked (${mode})`);
    nonces.push(new URL(calls[0].url).searchParams.get('nonce'));
    await assertSignedOut(page);
    assert.equal(await stored(browser), undefined, `something was stored (${mode})`);
    assert.deepEqual(await usersOf(google), [], `the token was sent to the API (${mode})`);
  }
  assert.notEqual(nonces[0], nonces[1], 'the nonce is not new for each sign-in');
  // The same account signs in when the nonce is right.
  await signInThroughPopup(browser);
  await browser.close();
});

test('[R10] closing the Google window leaves the User signed out, with no message', async () => {
  const browser = await launch();
  const page = await clickSignIn(browser, account(), 'cancel');
  assert.equal((await googleCalls(browser)).length, 1);
  await assertSignedOut(page);
  await sleep(500);
  assert.equal(await visible(page, ENDED), false);
  assert.equal(await visible(page, UNREACHABLE), false);
  assert.equal(await stored(browser), undefined);
  await browser.close();
});

test('[R11] the fake Google accepts an unsigned JWT-shaped token and the plain JSON one', async () => {
  const jwt = (claims) => `${encodePart({ alg: 'none', typ: 'JWT' })}.${encodePart(claims)}.`;
  const google = account();
  assertStatus(await postGoogle(jwt({ ...google, nonce: 'any' })), 200, 'a JWT-shaped token');
  assert.deepEqual((await usersOf(google)).map(([, email]) => email), [google.email]);
  const plain = account();
  assertStatus(await postGoogle(idToken(plain)), 200, 'a plain JSON token');
  assert.equal((await usersOf(plain)).length, 1);
  // The same rules apply to its claims.
  assertStatus(await postGoogle(jwt(account({ email_verified: false }))), 401, 'an unverified email');
  assertStatus(await postGoogle(`${encodePart({ alg: 'none' })}.not-json.`), 401, 'a payload that is not JSON');
});

// Last: it stops the API.
test('[R8] with the API answering 5xx or down, the popup says it cannot reach Peekaboo and keeps the sign-in', async () => {
  const browser = await launch();
  const { google, userId } = await signInThroughPopup(browser);

  const expire = async () => {
    const signIn = { ...(await stored(browser)), accessToken: accessTokenEnding(userId, -60) };
    await store(browser, signIn);
    return signIn;
  };
  const assertUnreachable = async (signIn) => {
    const page = await openPopup(browser);
    await page.getByText(UNREACHABLE).waitFor(WAIT);
    assert.equal(await visible(page, ENDED), false);
    assert.deepEqual(await stored(browser), signIn, 'the sign-in was changed');
    await page.close();
  };

  // A 5xx answer, imitated in the worker.
  let signIn = await expire();
  await browser.worker.evaluate(() => {
    self.realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{}', { status: 503 });
  });
  try {
    await assertUnreachable(signIn);
  } finally {
    await browser.worker.evaluate(() => (globalThis.fetch = self.realFetch));
  }

  signIn = await expire();
  await composeOk(['stop', 'api']);
  try {
    await assertUnreachable(signIn);
  } finally {
    await composeOk(['start', 'api']);
    await waitForHealth(200);
  }

  // Back up: the kept sign-in works.
  const page = await openPopup(browser);
  await page.getByText(`Signed in as ${google.email}`).waitFor(WAIT);
  assert.equal(await visible(page, UNREACHABLE), false);
  await assertNames((await stored(browser)).accessToken, userId);
  await browser.close();
});

// The settings of sign-in, test mode and the real Google check (ticket #6).
// Some tests of the real Google check need internet access, to reach Google.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  SECRET, TEST_MODE, account, allLogs, apiSetting, assertNotLogged, assertStatus, decodeJwt,
  getMe, hmac, idToken, postGoogle, rs256Token, rsaKey, signIn, signJwt, startStack, userCount,
  usersOf, withFakeGoogleKeys,
} from './auth-helpers.mjs';
import {
  cleanup, composeOk, down, health, inspect, logs, path, sleep, sql, waitFor, waitForHealth, withSettings,
} from './helpers.mjs';

let stack;
const started = () => (stack ??= startStack());
after(cleanup);

const recreate = (files, options = []) =>
  composeOk([...options, 'up', '-d', '--no-deps', '--force-recreate', 'api'], { files });

// Runs `body` while the API runs with changed settings.
const withApi = async (settings, body) => {
  await started();
  await withSettings('api', settings, async (files) => {
    await recreate(files);
    await waitForHealth(200);
    await body();
  });
};

const HAS_STARTED = /Nest application successfully started/;

// The API must name the bad setting and never serve requests.
async function assertRefused(settings, name) {
  await started();
  await withSettings('api', settings, async (files) => {
    await recreate(files);
    await waitFor(`the API to report ${name}`, async () => {
      const output = await logs('api');
      assert.ok(!HAS_STARTED.test(output), `the API started with a bad ${name}`);
      return output.includes(name);
    }, 60_000);
    for (let attempt = 0; attempt < 12; attempt++) {
      assert.equal((await health()).status, 0, 'the API is serving requests');
      await sleep(500);
    }
    assert.ok(!HAS_STARTED.test(await logs('api')), `the API started with a bad ${name}`);
  });
}

test('[R26] the API refuses to start when AUTH_TOKEN_SECRET is missing', async () => {
  await assertRefused({ AUTH_TOKEN_SECRET: null }, 'AUTH_TOKEN_SECRET');
});

test('[R26] the API refuses to start when AUTH_TOKEN_SECRET is empty', async () => {
  await assertRefused({ AUTH_TOKEN_SECRET: '' }, 'AUTH_TOKEN_SECRET');
});

test('[R26][R29] the API refuses a secret of 31 characters, without printing it', async () => {
  const short = 'short-secret-do-not-print-12345';
  assert.equal(short.length, 31);
  await assertRefused({ AUTH_TOKEN_SECRET: short }, 'AUTH_TOKEN_SECRET');
  assertNotLogged(await logs('api'), { 'rejected secret': short });
});

test('[R26][R16] the API accepts a secret of 32 characters and signs with it', async () => {
  const secret = 'exactly-32-characters-0123456789';
  assert.equal(secret.length, 32);
  await withApi({ TEST_MODE: 'true', AUTH_TOKEN_SECRET: secret }, async () => {
    const { parts } = decodeJwt((await signIn()).accessToken);
    assert.equal(parts[2], hmac(`${parts[0]}.${parts[1]}`, secret));
  });
});

for (const [name, value] of [['missing', null], ['empty', ''], ['blank', '   ']]) {
  test(`[R26] the API refuses to start when GOOGLE_CLIENT_ID is ${name}`, async () => {
    await assertRefused({ GOOGLE_CLIENT_ID: value }, 'GOOGLE_CLIENT_ID');
  });
}

for (const value of ['false', '1', 'TRUE']) {
  test(`[R23] the API refuses to start when TEST_MODE is "${value}"`, async () => {
    await assertRefused({ TEST_MODE: value }, 'TEST_MODE');
  });
}

test('[R25] the API refuses to start with test mode in production', async () => {
  await assertRefused({ ...TEST_MODE, NODE_ENV: 'production' }, 'TEST_MODE');
});

test('[R25][R22] in production without test mode, the API starts and refuses a fake token', async () => {
  await withApi({ NODE_ENV: 'production' }, async () => {
    // 401 needs internet: without it the real check answers 503.
    assertStatus(await postGoogle(idToken(account())), 401, 'a fake token in production');
    assertStatus(await getMe(), 404, 'the test route in production');
  });
});

const warnsOfTestMode = (output) =>
  output.split('\n').some((line) => /warn/i.test(line) && /test[ _-]?mode/i.test(line));

test('[R24][R20][R23] with TEST_MODE=true the API logs a warning and uses the fake Google', async () => {
  await withApi(TEST_MODE, async () => {
    await signIn();
    assert.ok(warnsOfTestMode(await logs('api')), 'no warning about test mode was logged');
  });
});

test('[R26][R27] the migration step needs neither AUTH_TOKEN_SECRET nor GOOGLE_CLIENT_ID', async () => {
  await started();
  stack = undefined;
  await down();
  await withSettings('migrate', { AUTH_TOKEN_SECRET: null, GOOGLE_CLIENT_ID: null }, async (files) => {
    await composeOk(['up', '--build', '-d'], { files });
    await waitForHealth(200);
    const migrate = await inspect('migrate');
    assert.equal(migrate.State.ExitCode, 0);
    const names = migrate.Config.Env.map((entry) => entry.split('=')[0]);
    assert.ok(!names.includes('AUTH_TOKEN_SECRET') && !names.includes('GOOGLE_CLIENT_ID'));
    assert.deepEqual(await sql("select to_regclass('public.refresh_tokens')"), ['refresh_tokens']);
  });
  stack = Promise.resolve();
});

test('[R28] values from an env file replace the Compose defaults', async () => {
  await started();
  const secret = `from-the-env-file-${randomUUID()}`;
  const clientId = 'from-the-env-file.apps.googleusercontent.com';
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  // Read the same way as a `.env` file next to compose.yaml, without touching the repository.
  const envFile = join(directory, 'test.env');
  writeFileSync(envFile, `AUTH_TOKEN_SECRET=${secret}\nGOOGLE_CLIENT_ID=${clientId}\n`);
  try {
    await withSettings('api', { TEST_MODE: 'true' }, async (files) => {
      await recreate(files, ['--env-file', envFile]);
      await waitForHealth(200);
      assert.equal(await apiSetting('GOOGLE_CLIENT_ID'), clientId);
      const { parts } = decodeJwt((await signIn()).accessToken);
      assert.equal(parts[2], hmac(`${parts[0]}.${parts[1]}`, secret));
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The API as `docker compose up` starts it, with no settings of ours.
async function withDefaults(body) {
  await started();
  await recreate([path('compose.yaml')]);
  await waitForHealth(200);
  await body();
}

// The claims of a good Google identity token for this client ID.
function googleClaims(clientId, changes = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://accounts.google.com', aud: clientId, sub: randomUUID(),
    email: `${randomUUID()}@example.com`, email_verified: true, iat: now, exp: now + 3600,
    // Only in this token: finding it in a log means that the log shows the token's content.
    jti: randomUUID(),
    ...changes,
  };
}

// Looks like a Google identity token for this service, but Google did not sign it.
const forgedGoogleToken = (clientId) =>
  rs256Token(googleClaims(clientId), rsaKey().privateKey, randomUUID().replaceAll('-', ''));

test('[R28][R22][R20] by default the stack starts with test mode off: a fake token gets 401, the test route 404', async () => {
  await withDefaults(async () => {
    const secret = await apiSetting('AUTH_TOKEN_SECRET');
    assert.ok(secret?.length >= 32, 'there is no default secret of 32 characters');
    assert.ok((await apiSetting('GOOGLE_CLIENT_ID'))?.trim(), 'there is no default client ID');
    const users = await userCount();
    // Needs internet: without it the real check answers 503.
    assertStatus(await postGoogle(idToken(account())), 401, 'a fake token');
    assert.equal(await userCount(), users);
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: randomUUID(), iat: now, exp: now + 600 }, { secret });
    assertStatus(await getMe(), 404, 'the test route');
    assertStatus(await getMe(token), 404, 'the test route with a good token');
    assert.ok(!warnsOfTestMode(await logs('api')), 'a test mode warning was logged');
  });
});

test('[R21][R29] the real check refuses a token that Google did not sign, and logs no token', async () => {
  await withDefaults(async () => {
    const forged = forgedGoogleToken(await apiSetting('GOOGLE_CLIENT_ID'));
    // The Google library puts a token it cannot read into its error message.
    const unreadable = `unreadable-${randomUUID()}`;
    const users = await userCount();
    for (const token of [forged, unreadable]) {
      const response = await postGoogle(token);
      assertStatus(response, 401, 'a token Google did not sign');
      assert.ok(!response.text.includes(token), 'the answer repeats the token');
    }
    assert.equal(await userCount(), users);
    const [, payload, signature] = forged.split('.');
    assertNotLogged(await allLogs(), {
      'forged token': forged, 'token payload': payload, 'token signature': signature,
      'unreadable token': unreadable, 'token secret': await apiSetting('AUTH_TOKEN_SECRET'),
    });
  });
});

test('[R21][R7][R29] the real check answers 503 when Google cannot be reached', async () => {
  await started();
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  const override = join(directory, 'override.yaml');
  const hosts = ['www.googleapis.com', 'oauth2.googleapis.com', 'accounts.google.com'];
  // Google's names lead to the API container itself, where nothing answers.
  writeFileSync(override, `services:\n  api:\n    environment:\n      AUTH_TOKEN_SECRET: ${SECRET}\n` +
    `    extra_hosts:\n${hosts.map((host) => `      - "${host}:127.0.0.1"`).join('\n')}\n`);
  try {
    await recreate([path('compose.yaml'), override]);
    await waitForHealth(200);
    const token = forgedGoogleToken(await apiSetting('GOOGLE_CLIENT_ID'));
    const users = await userCount();
    const response = await postGoogle(token);
    assertStatus(response, 503, 'sign-in while Google cannot be reached');
    assert.ok(!response.text.includes(token), 'the answer repeats the token');
    assert.equal(await userCount(), users);
    assert.equal((await health()).status, 200);
    assertNotLogged(await allLogs(), { 'identity token': token, 'token signature': token.split('.')[2] });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('[R21][R2][R5][R6][R29] the real check accepts only a good token that Google signed for our client ID', async () => {
  await started();
  const clientId = `${randomUUID()}.apps.googleusercontent.com`;
  const settings = { GOOGLE_CLIENT_ID: clientId, AUTH_TOKEN_SECRET: SECRET };
  await withFakeGoogleKeys(settings, async (signAsGoogle) => {
    const sent = {};
    const send = async (name, claims, key) => {
      const token = signAsGoogle(claims, key);
      const [, payload, signature] = token.split('.');
      Object.assign(sent, {
        [name]: token,
        [`payload of the ${name}`]: payload,
        [`signature of the ${name}`]: signature,
        [`content of the ${name}`]: claims.jti,
      });
      return { token, response: await postGoogle(token) };
    };

    // Google writes its issuer in both of these ways.
    for (const iss of ['https://accounts.google.com', 'accounts.google.com']) {
      const claims = googleClaims(clientId, { iss });
      const { response } = await send(`good token from ${iss}`, claims);
      assertStatus(response, 200, `a good token from ${iss}`);
      const users = await usersOf(claims);
      assert.equal(users.length, 1, 'the User was not created');
      assert.equal(users[0][1], claims.email);
      assert.equal(decodeJwt(response.body.accessToken).payload.sub, users[0][0]);
    }

    const now = Math.floor(Date.now() / 1000);
    const users = await userCount();
    const rows = await sql('select count(*) from refresh_tokens');
    const refused = {
      'token for another client ID': { aud: 'another-app.apps.googleusercontent.com' },
      'token from another issuer': { iss: 'https://accounts.example.com' },
      'expired token': { iat: now - 7200, exp: now - 3600 },
      'token with an unverified email': { email_verified: false },
      'token without email_verified': { email_verified: undefined },
      'token without an email': { email: undefined },
    };
    const attempts = Object.entries(refused).map(([name, changes]) => [name, googleClaims(clientId, changes)]);
    // Names Google's key, but another key signed it.
    attempts.push(['token signed with another key', googleClaims(clientId), rsaKey().privateKey]);
    for (const [name, claims, key] of attempts) {
      const { token, response } = await send(name, claims, key);
      assertStatus(response, 401, `a ${name}`);
      assert.ok(!response.text.includes(token) && !response.text.includes(claims.jti),
        `the answer to a ${name} shows the token`);
      assert.deepEqual(await usersOf(claims), [], `a ${name} created a User`);
    }
    assert.equal(await userCount(), users);
    assert.deepEqual(await sql('select count(*) from refresh_tokens'), rows);

    assertNotLogged(await allLogs(), { ...sent, 'token secret': SECRET });
  });
});

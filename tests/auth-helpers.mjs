// Shared helpers for the ticket #6 tests.
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compose, composeOk, down, inspect, path, runOk, sql, waitFor, waitForHealth, withSettings,
} from './helpers.mjs';

// Settings from the developer's shell must not change what the tests see.
for (const name of ['AUTH_TOKEN_SECRET', 'GOOGLE_CLIENT_ID', 'TEST_MODE', 'NODE_ENV']) {
  delete process.env[name];
}

export const API = 'http://127.0.0.1:3000';
export const SECRET = 'test-only-secret-0123456789-abcdefghijklmnop';
export const TEST_MODE = { TEST_MODE: 'true', AUTH_TOKEN_SECRET: SECRET };
// The value with which the fake Google imitates being unreachable.
export const UNREACHABLE = 'google-unreachable';
export const THIRTY_DAYS = 30 * 24 * 60 * 60;
export const FIFTEEN_MINUTES = 15 * 60;

// A fresh stack from an empty database. `settings` change the API's environment.
export async function startStack(settings) {
  await down();
  const boot = async (files) => {
    await composeOk(['up', '--build', '-d'], { files });
    await waitForHealth(200);
  };
  await (settings ? withSettings('api', settings, boot) : boot());
}

export async function request(method, route, { body, raw, headers = {} } = {}) {
  const content = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const response = await fetch(`${API}${route}`, {
    method,
    headers: { ...(content === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: content,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: the assertions look at the text.
  }
  return { status: response.status, text, body: json };
}

export const postGoogle = (idToken, headers) =>
  request('POST', '/auth/google', { body: { idToken }, headers });
export const postRefresh = (refreshToken, headers) =>
  request('POST', '/auth/refresh', { body: { refreshToken }, headers });
export const getMe = (accessToken) =>
  request('GET', '/test/me', {
    headers: accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` },
  });

export function assertStatus(response, status, what = 'the request') {
  assert.equal(response.status, status, `${what}: ${response.status} ${response.text.slice(0, 500)}`);
}

// A new Google account, as the fake Google reads it.
export function account(changes = {}) {
  const id = randomUUID();
  return { sub: `google-${id}`, email: `${id}@example.com`, email_verified: true, ...changes };
}
export const idToken = (googleAccount) => JSON.stringify(googleAccount);

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

// [id, email] of each User with this Google account.
export const usersOf = async ({ sub }) =>
  (await sql(`select id, email from users where google_subject = ${literal(sub)}`)).map((row) => row.split('|'));
export const userCount = async () => Number((await sql('select count(*) from users'))[0]);
export const refreshRowIds = (userId) =>
  sql(`select id from refresh_tokens where user_id = ${literal(userId)} order by id`);
export const expireRows = (condition) =>
  sql(`update refresh_tokens set expires_at = now() - interval '1 second' where ${condition}`);
export const byUser = (userId) => `user_id = ${literal(userId)}`;
export const byId = (id) => `id = ${literal(id)}`;

function assertToken(value, name) {
  assert.equal(typeof value, 'string', `${name} is not text`);
  assert.ok(value.length > 0, `${name} is empty`);
}

export async function signIn(googleAccount = account()) {
  const response = await postGoogle(idToken(googleAccount));
  assertStatus(response, 200, 'sign-in');
  const { accessToken, refreshToken } = response.body;
  assertToken(accessToken, 'accessToken');
  assertToken(refreshToken, 'refreshToken');
  const users = await usersOf(googleAccount);
  assert.equal(users.length, 1, 'expected exactly one User for the Google account');
  return { account: googleAccount, userId: users[0][0], accessToken, refreshToken };
}

export async function refresh(refreshToken) {
  const response = await postRefresh(refreshToken);
  assertStatus(response, 200, 'refresh');
  assertToken(response.body.accessToken, 'accessToken');
  return response.body.accessToken;
}

// The test route accepts the access token and names this User.
export async function assertNames(accessToken, userId) {
  const response = await getMe(accessToken);
  assertStatus(response, 200, 'GET /test/me');
  assert.ok(response.text.includes(userId), `the User ID is missing from: ${response.text}`);
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
export const decodeJwt = (token) => {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'the access token is not a JWT');
  const [header, payload] = parts.slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url')));
  return { header, payload, parts };
};
export const hmac = (data, secret, bits = 256) =>
  createHmac(`sha${bits}`, secret).update(data).digest('base64url');
export function signJwt(payload, { secret = SECRET, alg = 'HS256' } = {}) {
  const data = `${encode({ alg, typ: 'JWT' })}.${encode(payload)}`;
  return `${data}.${alg === 'none' ? '' : hmac(data, secret, Number(alg.slice(2)))}`;
}
export const encodePart = encode;

// The 32 bytes behind a refresh token written in hex or base64, otherwise null.
export function refreshBytes(token) {
  if (/^[0-9a-f]{64}$/i.test(token)) return Buffer.from(token, 'hex');
  if (/^([A-Za-z0-9_-]{43}=?|[A-Za-z0-9+/]{43}=?)$/.test(token)) return Buffer.from(token, 'base64');
  return null;
}

// Every usual way of writing the SHA-256 of the token, of its text or of its bytes.
export function hashesOf(token) {
  return [Buffer.from(token), refreshBytes(token)].filter(Boolean).flatMap((input) => {
    const digest = createHash('sha256').update(input).digest();
    const hex = digest.toString('hex');
    return [hex, `\\x${hex}`, digest.toString('base64'), digest.toString('base64url')];
  });
}

// The value of one environment variable of the running API container.
export async function apiSetting(name) {
  const { Config } = await inspect('api');
  return Config.Env.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
}

export const allLogs = async () => (await composeOk(['logs', '--no-color'])).output;

// Fails without printing the log or the value that leaked.
export function assertNotLogged(output, secrets) {
  for (const [name, value] of Object.entries(secrets)) {
    assert.ok(value, `no value to look for: ${name}`);
    for (const written of [value, JSON.stringify(value).slice(1, -1)]) {
      assert.ok(!output.includes(written), `the logs show the ${name}`);
    }
  }
}

export const rsaKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 });

// A token in the form of a Google identity token.
export function rs256Token(claims, privateKey, kid) {
  const data = `${encode({ alg: 'RS256', typ: 'JWT', kid })}.${encode(claims)}`;
  return `${data}.${sign('sha256', Buffer.from(data), privateKey).toString('base64url')}`;
}

// Answers every request with Google's public keys.
const KEY_SERVER = `import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
const file = (name) => readFileSync(new URL(name, import.meta.url));
createServer({ key: file('tls-key.pem'), cert: file('tls-cert.pem') }, (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(file('keys.json'));
}).listen(443, '127.0.0.1');
`;

// Runs `body` while the real Google check of the API gets its keys from a stand-in for
// Google's key server, inside the API container. `body` receives a function that signs
// tokens as Google would. Needs `openssl` on this machine, and no internet.
export async function withFakeGoogleKeys(settings, body) {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  try {
    const files = join(directory, 'google');
    mkdirSync(files);
    const config = join(directory, 'openssl.cnf');
    writeFileSync(config, '[req]\ndistinguished_name = name\nx509_extensions = extensions\nprompt = no\n' +
      '[name]\nCN = www.googleapis.com\n' +
      '[extensions]\nsubjectAltName = DNS:www.googleapis.com\nbasicConstraints = critical,CA:TRUE\n');
    await runOk('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config,
      '-keyout', join(files, 'tls-key.pem'), '-out', join(files, 'tls-cert.pem'),
    ]);
    const { privateKey, publicKey } = rsaKey();
    const kid = randomUUID().replaceAll('-', '');
    writeFileSync(join(files, 'keys.json'),
      JSON.stringify({ [kid]: publicKey.export({ type: 'spki', format: 'pem' }) }));
    writeFileSync(join(files, 'server.mjs'), KEY_SERVER);
    const override = join(directory, 'override.yaml');
    const environment = { ...settings, NODE_EXTRA_CA_CERTS: '/tmp/google/tls-cert.pem' };
    writeFileSync(override, `services:\n  api:\n    extra_hosts:\n      - "www.googleapis.com:127.0.0.1"\n` +
      `    environment:\n${Object.entries(environment)
        .map(([name, value]) => `      ${name}: ${JSON.stringify(value)}\n`).join('')}`);

    const options = { files: [path('compose.yaml'), override] };
    await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'api'], options);
    await composeOk(['cp', files, 'api:/tmp/google']);
    // Node reads the extra certificate only when it starts.
    await composeOk(['restart', 'api']);
    await waitForHealth(200);
    await composeOk(['exec', '-d', 'api', 'node', '/tmp/google/server.mjs']);
    const ask = "fetch('https://www.googleapis.com/oauth2/v1/certs', { signal: AbortSignal.timeout(5000) })" +
      '.then((response) => response.text()).then(console.log)';
    await waitFor('the stand-in for Google to answer', async () =>
      (await compose(['exec', '-T', 'api', 'node', '-e', ask])).stdout.includes(kid), 30_000);
    await body((claims, key = privateKey) => rs256Token(claims, key, kid));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

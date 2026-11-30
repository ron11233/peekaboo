// Refreshing a sign-in, the access token and the request check (ticket #6).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import {
  FIFTEEN_MINUTES, TEST_MODE, account, assertNames, assertStatus, byUser, decodeJwt, encodePart,
  expireRows, getMe, hashesOf, hmac, idToken, postGoogle, postRefresh, refresh, request, signIn,
  signJwt, startStack,
} from './auth-helpers.mjs';
import { cleanup, sql } from './helpers.mjs';

let stack;
const started = () => (stack ??= startStack(TEST_MODE));
after(cleanup);

test('[R9] a valid refresh token returns only a new access token, for the right User', async () => {
  await started();
  const first = await signIn();
  const second = await signIn();
  for (const [session, other] of [[first, second], [second, first]]) {
    const response = await postRefresh(session.refreshToken);
    assertStatus(response, 200, 'refresh');
    assert.deepEqual(Object.keys(response.body), ['accessToken']);
    const { accessToken } = response.body;
    assert.equal(decodeJwt(accessToken).payload.sub, session.userId);
    await assertNames(accessToken, session.userId);
    assert.ok(!(await getMe(accessToken)).text.includes(other.userId));
  }
});

test('[R9][R16] a refreshed access token is new and lasts 15 minutes from the refresh', async () => {
  await started();
  const session = await signIn();
  const original = decodeJwt(session.accessToken).payload;
  // Token times are whole seconds.
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const accessToken = await refresh(session.refreshToken);
  const { payload } = decodeJwt(accessToken);
  assert.notEqual(accessToken, session.accessToken);
  assert.ok(payload.iat > original.iat, 'the issue time did not move');
  assert.equal(payload.exp - payload.iat, FIFTEEN_MINUTES);
});

test('[R10] an unknown refresh token gets 401', async () => {
  await started();
  const session = await signIn();
  await refresh(session.refreshToken);
  const token = session.refreshToken;
  const middle = Math.floor(token.length / 2);
  const altered = token.slice(0, middle) + (token[middle] === 'a' ? 'b' : 'a') + token.slice(middle + 1);
  const [stored] = await sql(`select token_hash::text from refresh_tokens where ${byUser(session.userId)}`);
  assert.ok(hashesOf(token).includes(stored));
  const unknown = {
    'random hex': randomBytes(32).toString('hex'),
    'random base64': randomBytes(32).toString('base64url'),
    'plain text': 'not-a-token',
    'an altered token': altered,
    'a shortened token': token.slice(0, -4),
    'a longer token': `${token}AAAA`,
    // A copy of the database must not give access.
    'the stored hash': stored,
    'an access token': session.accessToken,
    'a quote': "' or '1'='1",
  };
  for (const [name, value] of Object.entries(unknown)) {
    assertStatus(await postRefresh(value), 401, name);
  }
  await refresh(token);
});

test('[R19] unknown and expired refresh tokens get one and the same answer', async () => {
  await started();
  const session = await signIn();
  await expireRows(byUser(session.userId));
  const expired = await postRefresh(session.refreshToken);
  const unknown = await postRefresh(randomBytes(32).toString('base64url'));
  assertStatus(expired, 401, 'an expired refresh token');
  assertStatus(unknown, 401, 'an unknown refresh token');
  assert.equal(expired.text, unknown.text);
});

test('[R16] an access token is signed with HS256 and AUTH_TOKEN_SECRET, and lasts 15 minutes', async () => {
  await started();
  const session = await signIn();
  for (const accessToken of [session.accessToken, await refresh(session.refreshToken)]) {
    const { header, payload, parts } = decodeJwt(accessToken);
    assert.equal(header.alg, 'HS256');
    assert.equal(parts[2], hmac(`${parts[0]}.${parts[1]}`, TEST_MODE.AUTH_TOKEN_SECRET));
    assert.equal(payload.exp - payload.iat, FIFTEEN_MINUTES);
    // The clock of the containers may differ a little from this machine's.
    assert.ok(Math.abs(payload.iat - Date.now() / 1000) < 120, 'the issue time is not now');
  }
});

test('[R16] an access token holds only our User ID and times', async () => {
  await started();
  const session = await signIn();
  const { payload } = decodeJwt(session.accessToken);
  assert.equal(payload.sub, session.userId);
  const others = Object.keys(payload).filter((key) => !['sub', 'iat', 'exp', 'nbf'].includes(key));
  assert.deepEqual(others, []);
});

// Two Users, and a token that the tests signed the way the API does.
async function twoUsers() {
  await started();
  const session = await signIn();
  const other = await signIn();
  const { payload } = decodeJwt(session.accessToken);
  // Passes, so that each refusal below is caused by what that token changes.
  await assertNames(signJwt(payload), session.userId);
  return { session, other, payload };
}

async function assertRefused(tokens) {
  for (const [name, token] of Object.entries(tokens)) {
    assertStatus(await getMe(token), 401, name);
  }
}

test('[R17] the request check accepts the access token and names its User', async () => {
  const { session, other } = await twoUsers();
  await assertNames(session.accessToken, session.userId);
  await assertNames(other.accessToken, other.userId);
});

test('[R17] a missing access token gets 401', async () => {
  const { session } = await twoUsers();
  const token = session.accessToken;
  const headers = {
    'no header': {},
    'an empty header': { authorization: '' },
    'Bearer without a token': { authorization: 'Bearer' },
    'the token without Bearer': { authorization: token },
    'another scheme': { authorization: `Basic ${token}` },
    'a cookie': { cookie: `accessToken=${token}` },
  };
  for (const [name, value] of Object.entries(headers)) {
    assertStatus(await request('GET', '/test/me', { headers: value }), 401, name);
  }
  assertStatus(await request('GET', `/test/me?access_token=${token}`), 401, 'a token in the address');
});

test('[R17] an altered access token gets 401', async () => {
  const { session, other, payload } = await twoUsers();
  const [header, body, signature] = session.accessToken.split('.');
  const flipped = (signature[10] === 'a' ? 'b' : 'a');
  await assertRefused({
    'another User ID': `${header}.${encodePart({ ...payload, sub: other.userId })}.${signature}`,
    'a later end': `${header}.${encodePart({ ...payload, exp: payload.exp + 3600 })}.${signature}`,
    'a changed signature': `${header}.${body}.${signature.slice(0, 10)}${flipped}${signature.slice(11)}`,
    'a shortened signature': `${header}.${body}.${signature.slice(0, -5)}`,
    'no signature': `${header}.${body}.`,
    'no signature part': `${header}.${body}`,
    'plain text': 'not-a-token',
    'a refresh token': session.refreshToken,
    'an identity token': encodePart(account()),
  });
});

test('[R17] an expired access token gets 401', async () => {
  const { payload } = await twoUsers();
  await assertRefused({
    'ended a minute before it was issued': signJwt({ ...payload, iat: payload.iat - 960, exp: payload.iat - 60 }),
    'ended long ago': signJwt({ ...payload, iat: 1, exp: 2 }),
  });
});

test('[R17] a wrongly signed access token, or one not signed with HS256, gets 401', async () => {
  const { payload } = await twoUsers();
  await assertRefused({
    'another secret': signJwt(payload, { secret: 'another-secret-0123456789-abcdefghijklmnop' }),
    HS384: signJwt(payload, { alg: 'HS384' }),
    HS512: signJwt(payload, { alg: 'HS512' }),
    unsigned: signJwt(payload, { alg: 'none' }),
  });
});

test('[R17] the request check needs no database lookup', async () => {
  const { session } = await twoUsers();
  await sql(`delete from users where id = '${session.userId}'`);
  await assertNames(session.accessToken, session.userId);
});

test('[R19] refused access tokens get one and the same answer', async () => {
  const { payload } = await twoUsers();
  const responses = [
    await getMe(),
    await getMe('not-a-token'),
    await getMe(signJwt({ ...payload, iat: 1, exp: 2 })),
    await getMe(signJwt(payload, { secret: 'another-secret-0123456789-abcdefghijklmnop' })),
  ];
  responses.forEach((response) => assertStatus(response, 401));
  assert.equal(new Set(responses.map((response) => response.text)).size, 1,
    `the answers differ: ${responses.map((response) => response.text).join(' / ')}`);
});

test('[R18] health, sign-in and refresh stay open, while the test route is protected', async () => {
  await started();
  const headers = { authorization: 'Bearer not-a-token' };
  assertStatus(await request('GET', '/test/me', { headers }), 401, 'the protected route');
  assertStatus(await request('GET', '/health'), 200, 'health without a token');
  assertStatus(await request('GET', '/health', { headers }), 200, 'health with a bad token');
  const signedIn = await postGoogle(idToken(account()), headers);
  assertStatus(signedIn, 200, 'sign-in with a bad token');
  assertStatus(await postRefresh(signedIn.body.refreshToken, headers), 200, 'refresh with a bad token');
});

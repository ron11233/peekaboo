// Sign-in with a Google identity token (ticket #6). Google is replaced by the fake of test mode.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  SECRET, TEST_MODE, THIRTY_DAYS, UNREACHABLE, account, allLogs, assertNames, assertNotLogged,
  assertStatus, byId, byUser, decodeJwt, expireRows, hashesOf, idToken, postGoogle, postRefresh,
  refresh, refreshBytes, refreshRowIds, request, signIn, signJwt, startStack, userCount, usersOf,
} from './auth-helpers.mjs';
import { cleanup, composeOk, logs, sql, waitFor } from './helpers.mjs';

let stack;
const started = () => (stack ??= startStack(TEST_MODE));
after(cleanup);

const tableExists = async () =>
  (await sql("select to_regclass('public.refresh_tokens') is not null"))[0] === 't';
const rowCount = async () => Number((await sql('select count(*) from refresh_tokens'))[0]);

test('[R1][R2][R20] a valid identity token returns 200 with both tokens and creates the User with the email', async () => {
  await started();
  const google = account();
  assert.deepEqual(await usersOf(google), []);
  const response = await postGoogle(idToken(google));
  assertStatus(response, 200, 'sign-in');
  assert.deepEqual(Object.keys(response.body).sort(), ['accessToken', 'refreshToken']);
  const users = await usersOf(google);
  assert.equal(users.length, 1);
  assert.equal(users[0][1], google.email);
  assert.equal(decodeJwt(response.body.accessToken).payload.sub, users[0][0]);
  await assertNames(response.body.accessToken, users[0][0]);
});

test('[R3] signing in again reuses the User and updates a changed email', async () => {
  await started();
  const google = account();
  const first = await signIn(google);
  const again = await signIn(google);
  assert.equal(again.userId, first.userId);

  const changed = { ...google, email: `changed-${google.email}` };
  const count = await userCount();
  const later = await signIn(changed);
  assert.equal(later.userId, first.userId);
  assert.deepEqual(await usersOf(google), [[first.userId, changed.email]]);
  assert.equal(await userCount(), count);
});

test('[R2][R3] two Google accounts with the same email are two Users', async () => {
  await started();
  const first = account();
  const second = account({ email: first.email });
  const one = await signIn(first);
  const two = await signIn(second);
  assert.notEqual(one.userId, two.userId);
  assert.notEqual(decodeJwt(one.accessToken).payload.sub, decodeJwt(two.accessToken).payload.sub);
});

test('[R4][R12] simultaneous first sign-ins create one User, and all succeed', async () => {
  await started();
  // Several rounds, so that the requests really overlap at least once.
  for (let round = 0; round < 5; round++) {
    const google = account();
    const count = await userCount();
    const responses = await Promise.all(Array.from({ length: 8 }, () => postGoogle(idToken(google))));
    responses.forEach((response) => assertStatus(response, 200, `sign-in in round ${round}`));
    const users = await usersOf(google);
    assert.equal(users.length, 1);
    assert.equal(await userCount(), count + 1);
    assert.equal((await refreshRowIds(users[0][0])).length, 8);
    const tokens = responses.map((response) => response.body.refreshToken);
    assert.equal(new Set(tokens).size, 8, 'refresh tokens were repeated');
    for (const response of responses) {
      assert.equal(decodeJwt(response.body.accessToken).payload.sub, users[0][0]);
    }
    for (const token of tokens) await refresh(token);
  }
});

test('[R5][R20] an invalid identity token gets 401 and creates no User', async () => {
  await started();
  const valid = await signIn();
  const users = await userCount();
  const rows = await rowCount();
  const google = account();
  const { sub, email } = google;
  const invalid = [
    'not-a-token',
    'aaaa.bbbb.cccc',
    idToken(google).slice(0, -1),
    '{}',
    '[]',
    'null',
    '"text"',
    '42',
    idToken({ email, email_verified: true }),
    idToken({ ...google, sub: '' }),
    idToken({ ...google, sub: 12345 }),
    // Our own tokens are not identity tokens.
    valid.accessToken,
    valid.refreshToken,
    signJwt({ sub, email, email_verified: true }),
  ];
  for (const [index, token] of invalid.entries()) {
    assertStatus(await postGoogle(token), 401, `invalid token ${index}`);
  }
  assert.equal(await userCount(), users);
  assert.equal(await rowCount(), rows);
});

const unverified = (google) => ({
  'an unverified email': { ...google, email_verified: false },
  'an unverified email written as text': { ...google, email_verified: 'false' },
  'no email_verified': { sub: google.sub, email: google.email },
  'no email': { sub: google.sub, email_verified: true },
  'an empty email': { ...google, email: '' },
});

test('[R6] a missing or unverified email gets 401 and creates no User', async () => {
  await started();
  await signIn();
  const users = await userCount();
  const rows = await rowCount();
  for (const [name, google] of Object.entries(unverified(account()))) {
    assertStatus(await postGoogle(idToken(google)), 401, name);
  }
  assert.equal(await userCount(), users);
  assert.equal(await rowCount(), rows);
});

test('[R6] a missing or unverified email does not change an existing User or sign them in', async () => {
  await started();
  const google = account();
  const { userId } = await signIn(google);
  const rows = await refreshRowIds(userId);
  const changed = { ...google, email: `changed-${google.email}` };
  for (const [name, token] of Object.entries(unverified(changed))) {
    assertStatus(await postGoogle(idToken(token)), 401, name);
  }
  assert.deepEqual(await usersOf(google), [[userId, google.email]]);
  assert.deepEqual(await refreshRowIds(userId), rows);
});

test('[R7] Google being unreachable gets 503 and creates nothing, and sign-in works afterwards', async () => {
  await started();
  await signIn();
  const users = await userCount();
  const rows = await rowCount();
  const response = await postGoogle(UNREACHABLE);
  assertStatus(response, 503, 'sign-in while Google is unreachable');
  assert.equal(await userCount(), users);
  assert.equal(await rowCount(), rows);
  await signIn();
});

for (const [route, field] of [['/auth/google', 'idToken'], ['/auth/refresh', 'refreshToken']]) {
  test(`[R8] POST ${route} gets 400 for a missing, empty or non-text ${field}`, async () => {
    await started();
    const session = await signIn();
    const users = await userCount();
    const rows = await rowCount();
    const valid = field === 'idToken' ? idToken(account()) : session.refreshToken;
    const cases = {
      'no body': {},
      'an empty object': { body: {} },
      'an array': { body: [] },
      'broken JSON': { raw: '{"' },
      'another field name': { body: { token: valid } },
      empty: { body: { [field]: '' } },
      null: { body: { [field]: null } },
      'a number': { body: { [field]: 12345 } },
      'a boolean': { body: { [field]: true } },
      'a list': { body: { [field]: [valid] } },
      'an object': { body: { [field]: { value: valid } } },
    };
    for (const [name, options] of Object.entries(cases)) {
      assertStatus(await request('POST', route, options), 400, name);
    }
    assert.equal(await userCount(), users);
    assert.equal(await rowCount(), rows);
    assertStatus(await request('POST', route, { body: { [field]: valid } }), 200, 'a valid request');
  });
}

test('[R13] refresh_tokens has its columns, all required, with id as the key and a unique token_hash', async () => {
  await started();
  assert.ok(await tableExists(), 'the refresh_tokens table is missing');
  const columns = await sql(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_schema = 'public' and table_name = 'refresh_tokens'`,
  );
  const byName = Object.fromEntries(columns.map((row) => [row.split('|')[0], row.split('|').slice(1)]));
  for (const name of ['id', 'user_id', 'token_hash', 'expires_at', 'created_at']) {
    assert.ok(byName[name], `the ${name} column is missing`);
    assert.equal(byName[name][1], 'NO', `${name} accepts null`);
  }
  assert.match(byName.expires_at[0], /^timestamp/);
  assert.match(byName.created_at[0], /^timestamp/);
  const indexes = await sql(
    `select i.indisprimary, string_agg(a.attname, ',') from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = 'refresh_tokens'::regclass and i.indisunique and i.indpred is null
     group by i.indexrelid, i.indisprimary`,
  );
  assert.ok(indexes.includes('t|id'), 'id is not the primary key');
  assert.ok(indexes.some((row) => row.endsWith('|token_hash')), 'token_hash is not unique');
  assert.ok(!indexes.some((row) => row.endsWith('|user_id')), 'a User could have only one sign-in');
});

test('[R13] deleting a User deletes their refresh tokens, which then get 401', async () => {
  await started();
  const gone = await signIn();
  const kept = await signIn();
  await sql(`delete from users where id = '${gone.userId}'`);
  assert.deepEqual(await refreshRowIds(gone.userId), []);
  assertStatus(await postRefresh(gone.refreshToken), 401, 'refresh of a deleted User');
  assert.equal((await refreshRowIds(kept.userId)).length, 1);
  await refresh(kept.refreshToken);
});

test('[R14] a refresh token is 32 random bytes', async () => {
  await started();
  const google = account();
  const tokens = [];
  for (let attempt = 0; attempt < 3; attempt++) tokens.push((await signIn(google)).refreshToken);
  for (const token of tokens) {
    assert.equal(refreshBytes(token)?.length, 32, 'the token is not 32 bytes in hex or base64');
  }
  assert.equal(new Set(tokens).size, tokens.length, 'a token was repeated');
});

test('[R14] the database holds only the SHA-256 hash of a refresh token', async () => {
  await started();
  const session = await signIn();
  const hashes = await sql(`select token_hash::text from refresh_tokens where ${byUser(session.userId)}`);
  assert.equal(hashes.length, 1);
  assert.ok(hashesOf(session.refreshToken).includes(hashes[0]), 'token_hash is not the SHA-256 of the token');

  const { stdout: dump } = await composeOk([
    'exec', '-T', 'db', 'sh', '-c', 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --data-only',
  ]);
  assert.ok(dump.includes(session.account.email), 'the dump is missing the data');
  const bytes = refreshBytes(session.refreshToken);
  assert.ok(bytes, 'the token is not 32 bytes in hex or base64');
  const forms = [
    session.refreshToken,
    bytes.toString('hex'),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('base64url'),
    // How the text of the token would look in a binary column.
    Buffer.from(session.refreshToken).toString('hex'),
    session.accessToken,
  ];
  for (const [index, form] of forms.entries()) {
    assert.ok(!dump.includes(form), `the database holds a token (form ${index})`);
  }
});

const timing = async (userId) => {
  const [row] = await sql(
    `select extract(epoch from expires_at - created_at), extract(epoch from expires_at - now()),
            expires_at::text, id
     from refresh_tokens where ${byUser(userId)}`,
  );
  assert.ok(row, 'no refresh token is stored');
  const [length, left, expiresAt, id] = row.split('|');
  return { length: Number(length), left: Number(left), expiresAt, id };
};

test('[R11] a refresh token ends 30 days after sign-in', async () => {
  await started();
  const { userId } = await signIn();
  const { length, left } = await timing(userId);
  assert.ok(Math.abs(length - THIRTY_DAYS) < 60, `it lasts ${length} seconds`);
  assert.ok(Math.abs(left - THIRTY_DAYS) < 60, `it ends in ${left} seconds`);
});

test('[R11][R9] using a refresh token does not move its end, replace it or add another', async () => {
  await started();
  const session = await signIn();
  // As if the sign-in was 29 days ago.
  await sql(
    `update refresh_tokens set created_at = now() - interval '29 days',
     expires_at = now() + interval '1 day' where ${byUser(session.userId)}`,
  );
  const before = await timing(session.userId);
  for (let use = 0; use < 3; use++) {
    await assertNames(await refresh(session.refreshToken), session.userId);
  }
  const afterwards = await timing(session.userId);
  assert.equal(afterwards.expiresAt, before.expiresAt, 'using the token moved its end');
  assert.equal(afterwards.id, before.id);
  assert.equal((await refreshRowIds(session.userId)).length, 1);
});

test('[R10][R11] a refresh token works until its end and gets 401 afterwards', async () => {
  await started();
  const session = await signIn();
  await sql(`update refresh_tokens set expires_at = now() + interval '1 minute' where ${byUser(session.userId)}`);
  await refresh(session.refreshToken);
  await expireRows(byUser(session.userId));
  assertStatus(await postRefresh(session.refreshToken), 401, 'an expired refresh token');
  assertStatus(await postRefresh(session.refreshToken), 401, 'an expired refresh token, again');
});

test('[R12] several sign-ins of one User stay active, and one ending leaves the others', async () => {
  await started();
  const google = account();
  const first = await signIn(google);
  const [firstRow] = await refreshRowIds(first.userId);
  const second = await signIn(google);
  assert.notEqual(second.refreshToken, first.refreshToken);
  await refresh(first.refreshToken);
  await refresh(second.refreshToken);
  await expireRows(byId(firstRow));
  assertStatus(await postRefresh(first.refreshToken), 401, 'the ended sign-in');
  await refresh(second.refreshToken);
});

test("[R15] a User's expired refresh tokens are deleted at their next sign-in; others stay", async () => {
  await started();
  const google = account();
  // Signs in and returns the id of the row that this added.
  const signInRow = async (who) => {
    const known = await sql('select id from refresh_tokens');
    const session = await signIn(who);
    const added = (await refreshRowIds(session.userId)).filter((id) => !known.includes(id));
    assert.equal(added.length, 1, 'the sign-in did not add one row');
    return { ...session, row: added[0] };
  };
  const expired = await signInRow(google);
  const expiredToo = await signInRow(google);
  const valid = await signInRow(google);
  const other = await signInRow(account());
  await expireRows(byId(expired.row));
  await expireRows(byId(expiredToo.row));
  await expireRows(byId(other.row));

  const next = await signInRow(google);
  assert.deepEqual((await refreshRowIds(next.userId)).sort(), [valid.row, next.row].sort());
  assert.deepEqual(await refreshRowIds(other.userId), [other.row], "another User's token was deleted");
  await refresh(valid.refreshToken);
  await refresh(next.refreshToken);
});

test('[R19] refused sign-ins give one and the same answer, which names no failed check', async () => {
  await started();
  await signIn();
  const refused = ['not-a-token', ...Object.values(unverified(account())).map(idToken)];
  const answers = [];
  for (const token of refused) {
    const response = await postGoogle(token);
    assertStatus(response, 401, 'a refused sign-in');
    assert.ok(!response.text.includes(token), 'the answer repeats the token');
    answers.push(response.text);
  }
  assert.equal(new Set(answers).size, 1, `the answers differ: ${[...new Set(answers)].join(' / ')}`);
});

test('[R19] the reason of a refused sign-in appears in the logs', async () => {
  await started();
  await signIn();
  for (const [token, status] of [['not-a-token', 401], [UNREACHABLE, 503]]) {
    const before = (await logs('api')).length;
    assertStatus(await postGoogle(token), status);
    await waitFor(`the API to log why it answered ${status}`,
      async () => (await logs('api')).length > before, 15_000);
  }
});

test('[R29] tokens and secrets appear in no log and no error answer', async () => {
  await started();
  const google = account();
  const session = await signIn(google);
  const newer = await refresh(session.refreshToken);
  await assertNames(newer, session.userId);

  const marker = `marker-${Date.now()}`;
  const sent = {
    'invalid identity token': `invalid-${marker}`,
    'unverified identity token': idToken(account({ email_verified: false })),
    'unknown refresh token': `unknown-${marker}`,
    'refused access token': signJwt({ sub: session.userId, exp: 1 }),
  };
  const answers = [
    await postGoogle(sent['invalid identity token']),
    await postGoogle(sent['unverified identity token']),
    await postRefresh(sent['unknown refresh token']),
    await request('GET', '/test/me', { headers: { authorization: `Bearer ${sent['refused access token']}` } }),
  ];
  answers.forEach((response) => assertStatus(response, 401));

  // An error of our own, while the tokens are being handled.
  const during = idToken(account());
  await sql('alter table refresh_tokens rename to refresh_tokens_hidden');
  try {
    for (const response of [await postGoogle(during), await postRefresh(session.refreshToken)]) {
      assert.ok(response.status >= 500, `expected a server error, got ${response.status}`);
      answers.push(response);
    }
  } finally {
    await sql('alter table refresh_tokens_hidden rename to refresh_tokens');
  }

  const secrets = {
    ...sent,
    'identity token': idToken(google),
    'identity token sent during our error': during,
    'refresh token': session.refreshToken,
    'access token': session.accessToken,
    'access token signature': session.accessToken.split('.')[2],
    'refreshed access token': newer,
    'token secret': SECRET,
  };
  const output = await allLogs();
  assert.match(output, /Nest application successfully started/);
  assertNotLogged(output, secrets);
  for (const { text } of answers) {
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!text.includes(value), `an error answer shows the ${name}`);
    }
  }
});

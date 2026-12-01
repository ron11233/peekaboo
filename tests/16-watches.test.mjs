// Create Watch and Get Watch (ticket #55), called through the API like the other end-to-end tests.
// Users sign in through the fake Google of test mode.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import {
  SECRET, TEST_MODE, assertStatus, byId, byUser, decodeJwt, request, signIn, signJwt, startStack,
} from './auth-helpers.mjs';
import { cleanup, sql, trySql } from './helpers.mjs';

let stack;
const started = () => (stack ??= startStack(TEST_MODE));
after(cleanup);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUEUE_ENDPOINT = 'http://127.0.0.1:4566';

const valid = (changes = {}) => ({
  pageAddress: 'https://example.com/product',
  selector: '#price',
  alternativeSelectors: ['.price', 'span[data-price]'],
  ...changes,
});

const bearer = (accessToken) => (accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` });
const createWatch = (session, body, options = {}) =>
  request('POST', '/watches', { body, headers: bearer(session?.accessToken), ...options });
const getWatch = (session, id) => request('GET', `/watches/${id}`, { headers: bearer(session?.accessToken) });

// Signs in a new User and creates a Watch for them.
async function watchOf(session, body = valid()) {
  const response = await createWatch(session, body);
  assertStatus(response, 201, 'create watch');
  return response.body.id;
}

const watchRow = async (id) => {
  const [row] = await sql(`select row_to_json(w) from watches w where ${byId(id)}`);
  return row === undefined ? undefined : JSON.parse(row);
};
const watchCount = async () => Number((await sql('select count(*) from watches'))[0]);

// The queues of the local queue and how many messages they hold.
async function queueState() {
  const sqs = await import('@aws-sdk/client-sqs');
  const client = new sqs.SQSClient({
    endpoint: QUEUE_ENDPOINT,
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    useQueueUrlAsEndpoint: false,
    maxAttempts: 1,
  });
  const send = (command, input) =>
    client.send(new sqs[command](input), { abortSignal: AbortSignal.timeout(15_000) });
  try {
    const { QueueUrls = [] } = await send('ListQueuesCommand', {});
    const state = {};
    for (const QueueUrl of QueueUrls.sort()) {
      const { Attributes } = await send('GetQueueAttributesCommand', { QueueUrl, AttributeNames: ['All'] });
      state[QueueUrl] = ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible',
        'ApproximateNumberOfMessagesDelayed'].map((name) => Attributes[name]);
    }
    return state;
  } finally {
    client.destroy();
  }
}

test('[R1] Create Watch with valid input returns 201 and only a UUID id', async () => {
  await started();
  const session = await signIn();
  const response = await createWatch(session, valid());
  assertStatus(response, 201, 'create watch');
  assert.deepEqual(Object.keys(response.body), ['id']);
  assert.match(response.body.id, UUID);
  const second = await createWatch(session, valid());
  assertStatus(second, 201, 'a second watch');
  assert.notEqual(second.body.id, response.body.id);
});

test('[R2][R11] the row holds the owner, the address, the selector and the alternatives in order, pending, with no observed value', async () => {
  await started();
  const session = await signIn();
  const body = valid({
    pageAddress: 'https://Example.com/a b?x=1&y=%C3%A9#frag ',
    selector: `div > a[title="it's, odd"]`,
    // Order and duplicates are kept, and commas, quotes and non-Latin text survive.
    alternativeSelectors: ['z', 'a,b', `q"uote's`, 'a,b', 'ñ 価格', 'm'],
  });
  const id = await watchOf(session, body);
  const row = await watchRow(id);
  assert.ok(row, 'no row was saved');
  assert.equal(row.id, id);
  assert.equal(row.user_id, session.userId);
  assert.equal(row.page_address, body.pageAddress);
  assert.equal(row.selector, body.selector);
  assert.deepEqual(row.alternative_selectors, body.alternativeSelectors);
  assert.equal(row.status, 'pending');
  assert.equal(row.observed_value, null);
  assert.ok(Math.abs(Date.parse(row.created_at) - Date.now()) < 120_000, 'created_at is not now');
});

test('[R3] an empty alternativeSelectors list is accepted and saved as an empty list', async () => {
  await started();
  const session = await signIn();
  const id = await watchOf(session, valid({ alternativeSelectors: [] }));
  assert.deepEqual((await watchRow(id)).alternative_selectors, []);
});

test('[R4][R13] Get Watch for one\'s own Watch returns 200 with exactly id, status "pending" and observedValue null', async () => {
  await started();
  const session = await signIn();
  const id = await watchOf(session);
  const response = await getWatch(session, id);
  assertStatus(response, 200, 'get watch');
  assert.deepEqual(response.body, { id, status: 'pending', observedValue: null });
  assert.deepEqual(Object.keys(response.body).sort(), ['id', 'observedValue', 'status']);
});

test('[R4] Get Watch shows an observed value and status once the row has them, in lower case', async () => {
  await started();
  const session = await signIn();
  const id = await watchOf(session);
  await sql(`update watches set observed_value = '19.99 EUR', status = 'active' where ${byId(id)}`);
  const response = await getWatch(session, id);
  assertStatus(response, 200, 'get watch');
  assert.deepEqual(response.body, { id, status: 'active', observedValue: '19.99 EUR' });
});

test('[R5] another User\'s Watch, an unknown ID and an ID that is not a UUID all get the same 404', async () => {
  await started();
  const owner = await signIn();
  const other = await signIn();
  const id = await watchOf(owner);
  // Passes, so that the refusals below are caused by who asks.
  assertStatus(await getWatch(owner, id), 200, 'the owner');
  const answers = {
    'another User': await getWatch(other, id),
    'an unknown UUID': await getWatch(other, randomUUID()),
    'an unknown UUID of the owner': await getWatch(owner, randomUUID()),
    'text': await getWatch(owner, 'not-a-uuid'),
    'a number': await getWatch(owner, '123'),
    'a quote': await getWatch(owner, encodeURIComponent("' or '1'='1")),
    'a UUID with extra text': await getWatch(owner, `${id}x`),
    'a very long ID': await getWatch(owner, 'a'.repeat(5000)),
  };
  for (const [name, response] of Object.entries(answers)) {
    assertStatus(response, 404, name);
    assert.ok(!response.text.includes(owner.userId), `${name}: the answer names the owner`);
    assert.equal(response.text, answers['another User'].text, `${name}: a different answer`);
  }
});

test('[R5] each User sees only their own Watches, and each Watch belongs to its creator', async () => {
  await started();
  const first = await signIn();
  const second = await signIn();
  const firstId = await watchOf(first, valid({ selector: '#first' }));
  const secondId = await watchOf(second, valid({ selector: '#second' }));
  assert.equal((await watchRow(firstId)).user_id, first.userId);
  assert.equal((await watchRow(secondId)).user_id, second.userId);
  assertStatus(await getWatch(first, firstId), 200, 'first sees own');
  assertStatus(await getWatch(second, secondId), 200, 'second sees own');
  assertStatus(await getWatch(first, secondId), 404, 'first asks for the second one');
  assertStatus(await getWatch(second, firstId), 404, 'second asks for the first one');
});

test('[R6] either route with no token or an invalid one gets 401, and creates no Watch', async () => {
  await started();
  const session = await signIn();
  const id = await watchOf(session);
  const { payload } = decodeJwt(session.accessToken);
  const tokens = {
    'no token': undefined,
    'text': 'not-a-token',
    'an empty token': '',
    'a token signed with another secret': signJwt(payload, { secret: `${SECRET}-other` }),
    'an expired token': signJwt({ ...payload, iat: payload.iat - 3600, exp: payload.iat - 1800 }),
    'a refresh token': session.refreshToken,
  };
  const rows = await watchCount();
  for (const [name, token] of Object.entries(tokens)) {
    const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
    assertStatus(await request('POST', '/watches', { body: valid(), headers }), 401, `create with ${name}`);
    assertStatus(await request('GET', `/watches/${id}`, { headers }), 401, `get with ${name}`);
  }
  // Not a bearer token.
  assertStatus(await request('GET', `/watches/${id}`,
    { headers: { authorization: `Basic ${session.accessToken}` } }), 401, 'a token that is not a bearer token');
  assert.equal(await watchCount(), rows);
  // Passes, so that each refusal above is caused by the token.
  assertStatus(await getWatch(session, id), 200, 'a valid token');
  assertStatus(await createWatch(session, valid()), 201, 'create with a valid token');
});

const bad = {
  'no body': {},
  'an empty object': { body: {} },
  'an array': { body: [] },
  'a string': { body: '"text"' },
  'broken JSON': { raw: '{"pageAddress": ' },
};
const FIELDS = ['pageAddress', 'selector', 'alternativeSelectors'];
const badField = (field) => {
  const without = valid();
  delete without[field];
  const cases = { [`${field} missing`]: without };
  const wrong = field === 'alternativeSelectors'
    ? { null: null, 'an empty string': '', 'text': '.price', 'a number': 5, 'an object': { 0: '.price' },
      'an element that is a number': ['.price', 5], 'an element that is empty': ['.price', ''],
      'an element that is null': [null], 'an element that is a list': [['.price']],
      'an element that is an object': [{ selector: '.price' }] }
    : { null: null, 'empty': '', 'a number': 5, 'a boolean': true, 'a list': ['x'], 'an object': { value: 'x' } };
  for (const [name, value] of Object.entries(wrong)) cases[`${field} is ${name}`] = valid({ [field]: value });
  return cases;
};

test('[R7][R12] a missing, empty or wrong-typed field gets 400 that names the field, and creates no row', async () => {
  await started();
  const session = await signIn();
  const rows = await watchCount();
  for (const field of FIELDS) {
    for (const [name, body] of Object.entries(badField(field))) {
      const response = await createWatch(session, body);
      assertStatus(response, 400, name);
      assert.ok(response.text.includes(field), `${name}: the message does not name ${field}: ${response.text}`);
    }
  }
  for (const [name, options] of Object.entries(bad)) {
    assertStatus(await createWatch(session, undefined, options), 400, name);
  }
  assert.equal(await watchCount(), rows);
  assertStatus(await createWatch(session, valid()), 201, 'a valid request');
  assert.equal(await watchCount(), rows + 1);
});

test('[R6][R7] the request is refused with 401 before its fields are checked', async () => {
  await started();
  const session = await signIn();
  assertStatus(await request('POST', '/watches', { body: {} }), 401, 'bad fields and no token');
  assertStatus(await createWatch(session, {}), 400, 'bad fields and a valid token');
});

test('[R10] extra fields in the body are ignored and cannot set the owner, status, value or ID', async () => {
  await started();
  const session = await signIn();
  const other = await signIn();
  const chosen = randomUUID();
  const response = await createWatch(session, valid({
    id: chosen, userId: other.userId, user_id: other.userId, status: 'active', observedValue: '1',
    observed_value: '1', extra: { any: 'thing' },
  }));
  assertStatus(response, 201, 'create watch');
  assert.notEqual(response.body.id, chosen);
  const row = await watchRow(response.body.id);
  assert.equal(row.user_id, session.userId);
  assert.equal(row.status, 'pending');
  assert.equal(row.observed_value, null);
  assert.equal(await watchRow(chosen), undefined);
});

test('[R8] creating a Watch queues nothing', async () => {
  await started();
  const session = await signIn();
  const before = await queueState();
  const id = await watchOf(session);
  assert.equal((await watchRow(id)).status, 'pending');
  assert.deepEqual(await queueState(), before);
});

test('[R9] the watches table has its columns, a default status and a null observed value', async () => {
  await started();
  const columns = await sql(`select column_name, data_type, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'watches' order by column_name`);
  const found = Object.fromEntries(columns.map((line) => line.split('|')).map(([name, type, nullable]) => [name, { type, nullable }]));
  const expected = {
    id: ['uuid', 'NO'], user_id: ['uuid', 'NO'], page_address: ['text', 'NO'], selector: ['text', 'NO'],
    alternative_selectors: ['ARRAY', 'NO'], status: ['text', 'NO'], observed_value: ['text', 'YES'],
    created_at: ['timestamp with time zone', 'NO'],
  };
  for (const [name, [type, nullable]] of Object.entries(expected)) {
    assert.deepEqual(found[name], { type, nullable }, `column ${name}`);
  }
  // A list of text.
  assert.equal((await sql("select udt_name from information_schema.columns where table_name = 'watches' and column_name = 'alternative_selectors'"))[0], '_text');
  const session = await signIn();
  const [row] = await sql(`insert into watches (user_id, page_address, selector, alternative_selectors)
    values ('${session.userId}', 'https://example.com', '#a', '{}') returning row_to_json(watches)`);
  const inserted = JSON.parse(row);
  assert.match(inserted.id, UUID);
  assert.equal(inserted.status, 'pending');
  assert.equal(inserted.observed_value, null);
  assert.ok(inserted.created_at, 'created_at has no default');
});

test('[R9] only pending, active and broken are accepted as a status', async () => {
  await started();
  const session = await signIn();
  const insert = (status) => trySql(`insert into watches (user_id, page_address, selector, alternative_selectors, status)
    values ('${session.userId}', 'https://example.com', '#a', '{}', '${status}')`);
  for (const status of ['pending', 'active', 'broken']) {
    const result = await insert(status);
    assert.equal(result.code, 0, `${status} was refused: ${result.output}`);
  }
  for (const status of ['Pending', 'ACTIVE', 'deleted', '']) {
    const result = await insert(status);
    assert.notEqual(result.code, 0, `"${status}" was accepted`);
    assert.match(result.output, /check|constraint/i);
  }
});

test('[R9] a Watch must belong to a User, and is deleted with its User', async () => {
  await started();
  const session = await signIn();
  const keeper = await signIn();
  const id = await watchOf(session);
  const kept = await watchOf(keeper);
  const orphan = await trySql(`insert into watches (user_id, page_address, selector, alternative_selectors)
    values ('${randomUUID()}', 'https://example.com', '#a', '{}')`);
  assert.notEqual(orphan.code, 0, 'a Watch of no User was accepted');
  assert.match(orphan.output, /foreign key|violates/i);
  const indexes = await sql(`select indexdef from pg_indexes where tablename = 'watches'`);
  assert.ok(indexes.some((definition) => /\(user_id\)/.test(definition)), 'user_id has no index');
  await sql(`delete from users where ${byId(session.userId)}`);
  assert.equal(await watchRow(id), undefined, 'the Watch outlived its User');
  assert.equal((await sql(`select count(*) from watches where ${byUser(session.userId)}`))[0], '0');
  assert.ok(await watchRow(kept), 'another User\'s Watch was deleted');
});

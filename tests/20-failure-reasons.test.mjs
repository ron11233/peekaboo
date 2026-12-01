// Failure reasons (ticket #9): why a Watch could not be created, and why a first Check could not
// read a value. Same stack as the first Check tests: API, worker, queue and the fake shop.
//
// R1  Create Watch refuses an address that the URL parser rejects, a selector that cheerio rejects,
//     and the existing shape errors, with 400 {reason: "invalid_input", message}, and creates no row
// R2  a scheme other than http or https gets 422 {reason: "address_not_allowed", message} and no row;
//     "HTTP://" and "HTTPS://" addresses are accepted and stored as sent
//     an address with a user name or a password gets 422 address_not_allowed and no row
// R3  when the first Check cannot be queued, Create Watch answers 500 {reason: "first_check_not_queued",
//     message} within 20 seconds, and the Watch is removed
// R4  page problems get a reason: 404 and 410 page_gone; 401, 403, 429 and Cloudflare's challenge
//     header (before the status code) blocked; other non-2xx, unreachable hosts and redirect loops
//     unreachable; 0 or 2 matches and empty text element_not_found
// R5  a value over 2,000 characters after cleaning gets value_too_long, counted in code points;
//     exactly 2,000 gives the value
// R6  after a Failure the Watch stays Pending with the reason, the job is gone, the page was requested
//     once, the problem is logged, and Confirm answers 409 "no value"
// R7  the first result wins: a stored reason or value is not changed by a later job
// R8  the failure_reason column is nullable text that refuses anything but the five codes
// R9  Get Watch and Confirm show failureReason, null unless a reason is set
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { assertStatus, byUser, request } from './auth-helpers.mjs';
import {
  cleanup, composeOk, inspect, logs, sleep, sql, trySql, waitFor,
} from './helpers.mjs';
import {
  SHOP, closeQueueClient, createWatchOn, getWatch, html, newSession, queueCounts, sendJob, setPage,
  shopRequests, startFirstCheckStack, waitForQueueEmpty, waitForValue, watchRow, withShop,
} from './first-check-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());
after(async () => {
  closeQueueClient();
  await cleanup();
});

const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });
const createWatch = (session, body) => request('POST', '/watches', { body, headers: bearer(session) });
const confirmWatch = (session, id) => request('POST', `/watches/${id}/confirm`, { headers: bearer(session) });
const watchesOf = async (session) => Number((await sql(`select count(*) from watches where ${byUser(session.userId)}`))[0]);
const NO_VALUE = 'The Watch has no value to confirm yet';
const REASONS = ['page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long'];

const valid = (changes = {}) => ({
  pageAddress: `${SHOP}/anything`,
  selector: '#t',
  alternativeSelectors: [],
  ...changes,
});

// Polls Get Watch every second until the first Check has stored a value or a reason.
async function waitForOutcome(session, id, timeout = 90_000) {
  let last;
  await waitFor(`the first Check of Watch ${id} to store a value or a reason`, async () => {
    last = await getWatch(session, id);
    assertStatus(last, 200, 'get watch');
    assert.ok('failureReason' in last.body, `Get Watch does not show failureReason: ${last.text}`);
    if (last.body.observedValue !== null || last.body.failureReason !== null) return true;
    await sleep(1000);
    return false;
  }, timeout);
  return last.body;
}

// Asserts a refusal of Create Watch: the status, the fixed code and a message in text.
function assertRefusal(response, status, reason, what) {
  assertStatus(response, status, what);
  assert.equal(response.body?.reason, reason, `${what}: ${response.text}`);
  assert.equal(typeof response.body.message === 'string' && response.body.message !== '', true, `${what}: no message in ${response.text}`);
}

// Creates a Watch for each case, each with a User of its own, and returns what each one shows.
// A case: { name, markup, options (object, or a function of the page path), selector, address }.
// Without `address`, the page is set on the fake shop.
async function outcomesOf(cases) {
  const launched = [];
  for (const one of cases) {
    const session = await newSession();
    let shop;
    let address = one.address;
    if (!address) {
      const path = `page-${randomUUID()}`;
      const options = typeof one.options === 'function' ? one.options(path) : one.options;
      shop = await setPage(one.markup ?? html('<span id="t">19.99 EUR</span>'), { ...options, path });
      address = shop.address;
    }
    launched.push({ one, session, shop, id: await createWatchOn(session, address, one.selector ?? '#t') });
  }
  const results = [];
  for (const { one, session, shop, id } of launched) {
    const body = await waitForOutcome(session, id);
    results.push({ one, session, shop, id, body });
  }
  await waitForQueueEmpty();
  return results;
}

// Every case must end Pending with no value, and the reason that the case names. A case with `once`
// (an answer by status code) must have been requested exactly once: no retry. Other cases are not
// counted, because a later ticket reads a page again with the browser before giving element_not_found.
async function assertReasons(cases) {
  for (const { one, id, shop, body } of await outcomesOf(cases)) {
    assert.equal(body.failureReason, one.reason, `${one.name}: ${JSON.stringify(body)}`);
    assert.equal(body.status, 'pending', one.name);
    assert.equal(body.observedValue, null, one.name);
    const row = await watchRow(id);
    assert.equal(row.failure_reason, one.reason, `${one.name}: row`);
    assert.equal(row.status, 'pending', one.name);
    assert.equal(row.observed_value, null, one.name);
    if (shop && one.once) assert.equal((await shopRequests(shop.path)).length, 1, `${one.name}: requests`);
  }
}

const withElement = html('<p>Price</p><span id="t">19.99 EUR</span>');
const answered = (status, headers) => ({ name: `${status}${headers ? ' with a challenge header' : ''}`, markup: withElement, options: { status, headers }, once: true });
const CHALLENGE = { 'cf-mitigated': 'challenge' };

// R1 -----------------------------------------------------------------------------------------------

test('[R1] an address that the URL parser rejects gets 400 invalid_input and a message, and creates no row', async () => {
  await started();
  const session = await newSession();
  for (const pageAddress of ['not a url', 'http://', 'http://exa mple.com', '/relative/path', 'example.com']) {
    assertRefusal(await createWatch(session, valid({ pageAddress })), 400, 'invalid_input', pageAddress);
  }
  assert.equal(await watchesOf(session), 0);
  assertStatus(await createWatch(session, valid()), 201, 'a valid request');
  assert.equal(await watchesOf(session), 1);
  await waitForQueueEmpty();
});

test('[R1] a selector that cheerio rejects gets 400 invalid_input and a message, and creates no row', async () => {
  await started();
  const session = await newSession();
  for (const selector of ['div[', '###', '::nope', '>>', 'div:nth-child(', 'p[', 'p >> a', '#']) {
    assertRefusal(await createWatch(session, valid({ selector })), 400, 'invalid_input', selector);
  }
  assert.equal(await watchesOf(session), 0);
  assertStatus(await createWatch(session, valid({ selector: 'div > span.price[data-x="1"]' })), 201, 'a valid selector');
  assert.equal(await watchesOf(session), 1);
  await waitForQueueEmpty();
});

test('[R1] the existing shape errors carry invalid_input and still name the field', async () => {
  await started();
  const session = await newSession();
  const cases = {
    pageAddress: [{ selector: '#t', alternativeSelectors: [] }, valid({ pageAddress: 5 }), valid({ pageAddress: '' })],
    selector: [{ pageAddress: valid().pageAddress, alternativeSelectors: [] }, valid({ selector: ['#t'] }), valid({ selector: '' })],
    alternativeSelectors: [{ pageAddress: valid().pageAddress, selector: '#t' }, valid({ alternativeSelectors: 'x' }), valid({ alternativeSelectors: [''] })],
  };
  for (const [field, bodies] of Object.entries(cases)) {
    for (const body of bodies) {
      const response = await createWatch(session, body);
      assertRefusal(response, 400, 'invalid_input', `${field}: ${JSON.stringify(body)}`);
      assert.ok(response.body.message.includes(field), `the message does not name ${field}: ${response.text}`);
    }
  }
  assert.equal(await watchesOf(session), 0);
  assertStatus(await createWatch(session, valid()), 201, 'a valid request');
  await waitForQueueEmpty();
});

// R2 -----------------------------------------------------------------------------------------------

test('[R2] ftp, file, javascript, data and mailto addresses get 422 address_not_allowed and a message, and create no row', async () => {
  await started();
  const session = await newSession();
  const addresses = [
    'ftp://example.com/file', 'FTP://example.com/file', 'file:///etc/passwd', 'javascript:alert(1)',
    'data:text/html,hello', 'mailto:someone@example.com',
  ];
  for (const pageAddress of addresses) {
    assertRefusal(await createWatch(session, valid({ pageAddress })), 422, 'address_not_allowed', pageAddress);
  }
  assert.equal(await watchesOf(session), 0);
  assertStatus(await createWatch(session, valid()), 201, 'an http address');
  assert.equal(await watchesOf(session), 1);
  await waitForQueueEmpty();
});

test('[R2] HTTP:// and HTTPS:// addresses are accepted and stored exactly as sent', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(html('<span id="t">19.99 EUR</span>'));
  const sent = [`HTTP://fake-shop:8080/${page.path}`, 'HTTPS://Example.com/Some/Path?Q=1#Frag'];
  const ids = [];
  for (const pageAddress of sent) {
    const response = await createWatch(session, valid({ pageAddress }));
    assertStatus(response, 201, pageAddress);
    ids.push(response.body.id);
  }
  for (const [index, id] of ids.entries()) assert.equal((await watchRow(id)).page_address, sent[index]);
  // Only the scheme http or https counts, in any case: a longer name that starts like it does not.
  assertRefusal(await createWatch(session, valid({ pageAddress: 'HTTPX://fake-shop:8080/x' })), 422, 'address_not_allowed', 'HTTPX');
  // The upper case scheme is read like any other.
  assert.equal((await waitForValue(session, ids[0])).observedValue, '19.99 EUR');
  await waitForQueueEmpty();
});

test('[R2] an address with a user name or a password gets 422 address_not_allowed and a message, and creates no row', async () => {
  await started();
  const session = await newSession();
  const addresses = [
    'https://user:pass@fake-shop:8080/private', 'http://user@fake-shop:8080/private',
    'HTTP://:secret@fake-shop:8080/private',
  ];
  for (const pageAddress of addresses) {
    assertRefusal(await createWatch(session, valid({ pageAddress })), 422, 'address_not_allowed', pageAddress);
  }
  assert.equal(await watchesOf(session), 0);
  // The same address without the credentials is fine.
  assertStatus(await createWatch(session, valid({ pageAddress: 'https://fake-shop:8080/private' })), 201, 'without credentials');
  assert.equal(await watchesOf(session), 1);
  await waitForQueueEmpty();
});

// R3 -----------------------------------------------------------------------------------------------

test('[R3] when the first Check cannot be queued, Create Watch answers 500 first_check_not_queued within 20 seconds and the Watch is removed', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(html('<div id="t">19.99</div>'));
  assert.equal(await watchesOf(session), 0);
  await composeOk(['pause', 'localstack'], { files: withShop() });
  try {
    const began = Date.now();
    const response = await createWatch(session, valid({ pageAddress: page.address }));
    assert.ok(Date.now() - began < 20_000, `the request took ${Date.now() - began} ms`);
    assertRefusal(response, 500, 'first_check_not_queued', 'create watch');
    assert.equal(await watchesOf(session), 0, 'the Watch is still there');
  } finally {
    await composeOk(['unpause', 'localstack'], { files: withShop() });
  }
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  // A send that timed out may still have arrived: the worker drops a job of a Watch that is gone.
  await waitForQueueEmpty(120_000);
  assert.equal(await watchesOf(session), 0, 'the Watch came back');
  assert.equal((await shopRequests(page.path)).length, 0, 'the worker read the page of a removed Watch');
  // And creation works again.
  const id = await createWatchOn(session, page.address);
  assert.equal((await waitForValue(session, id, 120_000)).observedValue, '19.99');
  assert.equal(await watchesOf(session), 1);
  await waitForQueueEmpty();
});

// R4 -----------------------------------------------------------------------------------------------

test('[R4] 404 and 410 give page_gone, even when the page body holds the element', async () => {
  await started();
  await assertReasons([
    { ...answered(404), reason: 'page_gone' },
    { ...answered(410), reason: 'page_gone' },
    { name: '404 with no body', markup: '', options: { status: 404 }, reason: 'page_gone', once: true },
  ]);
});

test('[R4] 401, 403, 429 and a Cloudflare challenge on any status give blocked', async () => {
  await started();
  await assertReasons([
    { ...answered(401), reason: 'blocked' },
    { ...answered(403), reason: 'blocked' },
    { ...answered(429), reason: 'blocked' },
    // The header counts before the status code, and before the element that the page holds.
    { ...answered(200, CHALLENGE), reason: 'blocked' },
    { ...answered(503, CHALLENGE), reason: 'blocked' },
    { ...answered(404, CHALLENGE), reason: 'blocked' },
  ]);
});

test('[R4] other non-2xx answers, a redirect loop, an unknown host and a refused connection give unreachable', async () => {
  await started();
  await assertReasons([
    { ...answered(500), reason: 'unreachable' },
    { ...answered(502), reason: 'unreachable' },
    { ...answered(503), reason: 'unreachable' },
    { ...answered(400), reason: 'unreachable' },
    { ...answered(451), reason: 'unreachable' },
    {
      name: 'a redirect loop', markup: '', reason: 'unreachable',
      options: (path) => ({ status: 302, headers: { location: `${SHOP}/${path}` } }),
    },
    { name: 'an unknown host', address: 'http://peekaboo-no-such-host.invalid/page', reason: 'unreachable' },
    { name: 'a refused connection', address: 'http://fake-shop:8081/page', reason: 'unreachable' },
  ]);
});

test('[R4] no match, two matches and empty text give element_not_found', async () => {
  await started();
  await assertReasons([
    { name: 'no match', markup: html('<p>nothing here</p>'), reason: 'element_not_found' },
    { name: 'two matches', markup: html('<span class="t">a</span><span class="t">b</span>'), selector: '.t', reason: 'element_not_found' },
    { name: 'blank text', markup: html('<span id="t">   </span>'), reason: 'element_not_found' },
    { name: 'a non-breaking space', markup: html('<span id="t">&nbsp;&nbsp;</span>'), reason: 'element_not_found' },
    { name: 'only a script', markup: html('<div id="t"><script>var price = 1;</script><style>b {}</style></div>'), reason: 'element_not_found' },
    { name: 'an empty element', markup: html('<span id="t"></span>'), reason: 'element_not_found' },
  ]);
});

test('[R4] a 2xx page with the element and no header still gives its value, with failureReason null', async () => {
  await started();
  const cases = [
    { name: 'plain 200', markup: withElement },
    { name: 'another cf-mitigated value', markup: withElement, options: { headers: { 'cf-mitigated': 'something-else' } } },
  ];
  for (const { one, id, body } of await outcomesOf(cases)) {
    assert.equal(body.observedValue, '19.99 EUR', one.name);
    assert.equal(body.failureReason, null, one.name);
    assert.equal((await watchRow(id)).failure_reason, null, one.name);
  }
});

// R5 -----------------------------------------------------------------------------------------------

const textElement = (text) => html(`<div id="t">${text}</div>`);

test('[R5] exactly 2,000 characters after cleaning give the value, whatever the bytes, and 2,001 give value_too_long', async () => {
  await started();
  const euros = '€'.repeat(2000);
  const emoji = '\u{1F600}'.repeat(2000);
  const cases = [
    { name: '2000 letters', markup: textElement('a'.repeat(2000)), value: 'a'.repeat(2000) },
    // 6,000 bytes in UTF-8, still 2,000 characters.
    { name: '2000 euro signs', markup: textElement(euros), value: euros },
    // 2,000 code points, but 4,000 UTF-16 units.
    { name: '2000 emoji', markup: textElement(emoji), value: emoji },
    {
      name: 'padding and a script that are cleaned away',
      markup: textElement(`${' \n '.repeat(300)}<script>${'x'.repeat(3000)}</script>${'a'.repeat(1990)}${' '.repeat(50)}<br>${'b'.repeat(9)}${'\t'.repeat(100)}`),
      value: `${'a'.repeat(1990)} ${'b'.repeat(9)}`,
    },
    { name: '2001 letters', markup: textElement('a'.repeat(2001)), reason: 'value_too_long' },
    { name: '2001 euro signs', markup: textElement('€'.repeat(2001)), reason: 'value_too_long' },
    { name: '2001 emoji', markup: textElement('\u{1F600}'.repeat(2001)), reason: 'value_too_long' },
    { name: '2002 after cleaning', markup: textElement(`${'a'.repeat(2000)}   <br>  b`), reason: 'value_too_long' },
  ];
  for (const { one, id, body } of await outcomesOf(cases)) {
    assert.equal(body.status, 'pending', one.name);
    const row = await watchRow(id);
    if (one.reason) {
      assert.equal(body.failureReason, one.reason, `${one.name}: ${JSON.stringify(body).slice(0, 200)}`);
      assert.equal(body.observedValue, null, one.name);
      assert.equal(row.observed_value, null, one.name);
      assert.equal(row.failure_reason, one.reason, one.name);
    } else {
      assert.equal(body.failureReason, null, one.name);
      assert.equal(body.observedValue, one.value, one.name);
      assert.equal(row.observed_value, one.value, one.name);
      assert.equal(row.failure_reason, null, one.name);
    }
  }
});

// R6 -----------------------------------------------------------------------------------------------

test('[R6] after a Failure the Watch stays Pending with the reason, the job is gone, the page was read once, the problem is logged and Confirm answers 409', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(withElement, { status: 404 });
  const id = await createWatchOn(session, page.address);
  const body = await waitForOutcome(session, id);
  assert.deepEqual(
    { id: body.id, status: body.status, observedValue: body.observedValue, failureReason: body.failureReason },
    { id, status: 'pending', observedValue: null, failureReason: 'page_gone' },
  );
  await waitForQueueEmpty();
  assert.deepEqual(await queueCounts(), { waiting: 0, inFlight: 0, delayed: 0 });
  // No retry: nothing asks for the page again, however long the job would take to come back.
  await sleep(5000);
  assert.equal((await shopRequests(page.path)).length, 1);
  assert.deepEqual(await queueCounts(), { waiting: 0, inFlight: 0, delayed: 0 });

  // The operator still gets the free text next to the Watch.
  const logged = (await logs('worker')).split('\n').filter((text) => text.includes(id));
  assert.ok(logged.length > 0, 'the worker did not log anything with the Watch ID');
  assert.ok(logged.some((text) => text.includes('404')), `no logged line with the Watch ID says what the page answered:\n${logged.join('\n')}`);

  const before = await watchRow(id);
  const response = await confirmWatch(session, id);
  assertStatus(response, 409, 'confirm');
  assert.ok(response.text.includes(NO_VALUE), response.text);
  assert.deepEqual(await watchRow(id), before, 'the refused confirm changed the row');
  assert.equal((await getWatch(session, id)).body.failureReason, 'page_gone');
});

// R7 -----------------------------------------------------------------------------------------------

test('[R7] a second job after a stored reason does not change it, even when the page now gives the value, and does not read the page', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(withElement, { status: 404 });
  const id = await createWatchOn(session, page.address);
  assert.equal((await waitForOutcome(session, id)).failureReason, 'page_gone');
  await waitForQueueEmpty();

  // Now the page has the value: setting it again also clears the fake shop's request list.
  await setPage(withElement, { path: page.path });
  await sendJob(id);
  await waitForQueueEmpty();
  let row = await watchRow(id);
  assert.equal(row.failure_reason, 'page_gone');
  assert.equal(row.observed_value, null);
  assert.equal((await shopRequests(page.path)).length, 0, 'the worker read the page again');

  // And a page that would give another reason does not change it either.
  await setPage(withElement, { path: page.path, status: 403 });
  await sendJob(id);
  await waitForQueueEmpty();
  row = await watchRow(id);
  assert.equal(row.failure_reason, 'page_gone');
  assert.equal((await getWatch(session, id)).body.failureReason, 'page_gone');
});

test('[R7] a second job after a stored value does not add a reason, change the value or read the page', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(withElement);
  const id = await createWatchOn(session, page.address);
  assert.equal((await waitForValue(session, id)).observedValue, '19.99 EUR');
  await waitForQueueEmpty();

  await setPage(html('<span id="t">other value</span>'), { path: page.path });
  await sendJob(id);
  await waitForQueueEmpty();
  await setPage(withElement, { path: page.path, status: 404 });
  await sendJob(id);
  await waitForQueueEmpty();
  const row = await watchRow(id);
  assert.equal(row.observed_value, '19.99 EUR');
  assert.equal(row.failure_reason, null);
  assert.equal((await shopRequests(page.path)).length, 0, 'the worker read the page again');
  const answer = await getWatch(session, id);
  assert.equal(answer.body.observedValue, '19.99 EUR');
  assert.equal(answer.body.failureReason, null);
});

// R8 -----------------------------------------------------------------------------------------------

test('[R8] failure_reason is nullable text, empty for a Watch with a value, and refuses anything but the five codes', async () => {
  await started();
  const column = await sql(`select data_type, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'watches' and column_name = 'failure_reason'`);
  assert.deepEqual(column, ['text|YES']);

  // A Watch that has its value, so that the worker has nothing more to write.
  const session = await newSession();
  const page = await setPage(withElement);
  const id = await createWatchOn(session, page.address);
  await waitForValue(session, id);
  await waitForQueueEmpty();
  const update = (value) =>
    trySql(`update watches set failure_reason = ${value === null ? 'null' : `'${value}'`} where id = '${id}'`);
  for (const value of [...REASONS, null]) {
    const result = await update(value);
    assert.equal(result.code, 0, `${value} was refused: ${result.output}`);
    assert.equal((await watchRow(id)).failure_reason, value);
  }
  for (const value of ['', 'Blocked', 'BLOCKED', 'broken', 'timeout', 'other', 'page gone', 'element-not-found']) {
    const result = await update(value);
    assert.notEqual(result.code, 0, `"${value}" was accepted`);
  }
  assert.equal((await watchRow(id)).failure_reason, null);
});

// R9 -----------------------------------------------------------------------------------------------

test('[R9] Get Watch and Confirm show failureReason as null for a Watch with a value', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(withElement);
  const id = await createWatchOn(session, page.address);
  const seen = await waitForValue(session, id);
  assert.ok('failureReason' in seen, 'Get Watch does not show failureReason');
  assert.equal(seen.failureReason, null);
  assert.equal(seen.observedValue, '19.99 EUR');

  const confirmed = await confirmWatch(session, id);
  assertStatus(confirmed, 200, 'confirm');
  assert.ok('failureReason' in confirmed.body, 'Confirm does not show failureReason');
  assert.equal(confirmed.body.failureReason, null);
  assert.equal(confirmed.body.status, 'active');
  assert.equal(confirmed.body.observedValue, '19.99 EUR');
  // Confirming again changes nothing and shows the same.
  const again = await confirmWatch(session, id);
  assertStatus(again, 200, 'second confirm');
  assert.deepEqual(again.body, confirmed.body);
  const got = await getWatch(session, id);
  assert.equal(got.body.failureReason, null);
  await waitForQueueEmpty();
});

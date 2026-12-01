// Create Watch refuses text that PostgreSQL cannot store (ticket #55, QA finding), through the API.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { TEST_MODE, assertStatus, request, signIn, startStack } from './auth-helpers.mjs';
import { cleanup, sql } from './helpers.mjs';

let stack;
const started = () => (stack ??= startStack(TEST_MODE));
after(cleanup);

const valid = (changes = {}) => ({
  pageAddress: 'https://example.com/product',
  selector: '#price',
  alternativeSelectors: ['.price'],
  ...changes,
});
const create = (session, body) =>
  request('POST', '/watches', { body, headers: { authorization: `Bearer ${session.accessToken}` } });
const watchCount = async () => Number((await sql('select count(*) from watches'))[0]);

test('[R7] text with a NUL character gets 400 that names the field, not 500, and creates no row', async () => {
  await started();
  const session = await signIn();
  const rows = await watchCount();
  const cases = {
    pageAddress: valid({ pageAddress: 'https://e.com/a\u0000b' }),
    selector: valid({ selector: 'a\u0000b' }),
    alternativeSelectors: valid({ alternativeSelectors: ['.ok', 'a\u0000b'] }),
  };
  for (const [field, body] of Object.entries(cases)) {
    const response = await create(session, body);
    assertStatus(response, 400, `NUL in ${field}`);
    assert.ok(response.text.includes(field), `the message does not name ${field}: ${response.text}`);
  }
  assert.equal(await watchCount(), rows);
  // Passes, so that the refusals above are caused by the NUL.
  assertStatus(await create(session, valid()), 201, 'a valid request');
  assert.equal(await watchCount(), rows + 1);
});

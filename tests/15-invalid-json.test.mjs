// A body that is not valid JSON may hold a token, so nothing may quote it (ticket #6).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { TEST_MODE, allLogs, assertStatus, request, startStack } from './auth-helpers.mjs';
import { cleanup } from './helpers.mjs';

after(cleanup);

test('[R8][R29] a body that is not valid JSON gets 400, and no part of it is repeated or logged', async () => {
  await startStack(TEST_MODE);
  for (const [route, field] of [['/auth/google', 'idToken'], ['/auth/refresh', 'refreshToken']]) {
    // Without quotes around the token. The JSON parser's own message quotes where it stopped.
    const response = await request('POST', route, { raw: `{"${field}": Zq7Xv9-token-without-quotes}` });
    assertStatus(response, 400, `broken JSON sent to ${route}`);
    assert.ok(!response.text.includes('Zq7'), `the answer quotes the body: ${response.text}`);
  }
  const output = await allLogs();
  assert.match(output, /Nest application successfully started/);
  assert.ok(!output.includes('Zq7'), 'the logs quote the body');
});

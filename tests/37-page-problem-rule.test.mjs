// Which errors of the request and the download are a problem with the page (ticket #18). An
// unexpected error cannot be caused from outside, so the rule has a unit test. Nothing is started.
//
// R6  only a failed request, a broken download and a timeout are the page; anything unrecognised is
//     our own
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

// Node reads the TypeScript file itself, which works because it has no runtime imports.
const rule = async () => (await import('../server/src/first-check/fetch-errors.ts')).isPageProblem;

// A server of the test's own that gives real errors of `fetch`.
async function withServer(handler, body) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await body(`http://127.0.0.1:${server.address().port}/`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

// The error of requesting and downloading, as the reader does it.
async function errorOf(address, milliseconds = 5000) {
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(milliseconds) });
    await response.arrayBuffer();
  } catch (error) {
    return error;
  }
  return assert.fail(`reading ${address} did not fail`);
}

async function assertPageProblem(error, name, message) {
  const isPageProblem = await rule();
  assert.equal(error.name, name, `the test made another error: ${error}`);
  if (message) assert.equal(error.message, message, 'the test made another error');
  assert.equal(isPageProblem(error), true, `${error.name}: ${error.message} is a problem with the page`);
}

test('[R6] a refused connection is a problem with the page', async () => {
  const address = await withServer(() => {}, async (url) => url);
  await assertPageProblem(await errorOf(address), 'TypeError', 'fetch failed');
});

test('[R6] a redirect loop is a problem with the page', async () => {
  await withServer((request, response) => response.writeHead(302, { location: '/' }).end(), async (url) => {
    await assertPageProblem(await errorOf(url), 'TypeError', 'fetch failed');
  });
});

test('[R6] a download that is cut off is a problem with the page', async () => {
  const cutOff = (request, response) => {
    response.writeHead(200, { 'content-length': '1000' });
    response.write('part of a page', () => response.socket.destroy());
  };
  await withServer(cutOff, async (url) => assertPageProblem(await errorOf(url), 'TypeError', 'terminated'));
});

test('[R6] a download that cannot be decoded is a problem with the page', async () => {
  const garbled = (request, response) => response.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip');
  await withServer(garbled, async (url) => assertPageProblem(await errorOf(url), 'TypeError', 'terminated'));
});

test('[R6] a time limit that runs out while waiting for the answer is a problem with the page', async () => {
  await withServer(() => {}, async (url) => assertPageProblem(await errorOf(url, 200), 'TimeoutError'));
});

test('[R6] a time limit that runs out during the download is a problem with the page', async () => {
  const endless = (request, response) => response.writeHead(200).write('the start');
  await withServer(endless, async (url) => assertPageProblem(await errorOf(url, 500), 'TimeoutError'));
});

test('[R6] anything unrecognised is our own error, not the page', async () => {
  const isPageProblem = await rule();
  const thrownBy = (action) => {
    try {
      action();
    } catch (error) {
      return error;
    }
    return assert.fail('nothing was thrown');
  };
  const unrecognised = {
    'an Error': new Error('boom'),
    'a mistake in our code': thrownBy(() => null.text),
    'another TypeError of fetch': await errorOf('not a web address'),
    'an Error that only says "fetch failed"': new Error('fetch failed'),
    'an Error that only says "terminated"': new Error('terminated'),
    'a RangeError': new RangeError('Maximum call stack size exceeded'),
    'a SyntaxError': thrownBy(() => JSON.parse('{')),
    'an abort that is not a timeout': new DOMException('This operation was aborted', 'AbortError'),
    'a text': 'fetch failed',
    'an object that is no error': { message: 'fetch failed' },
    'nothing': undefined,
    'null': null,
  };
  for (const [what, error] of Object.entries(unrecognised)) {
    assert.equal(isPageProblem(error), false, `${what} counts as a problem with the page`);
  }
  // The rule does tell them apart.
  assert.equal(isPageProblem(new TypeError('fetch failed')), true);
});

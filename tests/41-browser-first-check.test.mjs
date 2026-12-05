// A first Check falls back to a browser (ticket #19), through the API, the queue and the worker with
// its real browser, running in the Compose stack. Nothing is faked but the websites.
//
// R1  the browser reads the page when the selector matches no element or several, or the text is empty
// R2  a value read plainly is saved with reading_method "plain", and the page is requested once
// R3  a page problem or a too long plain value is saved at once, without the browser
// R4  the browser reads the rendered visible text, cleaned like plain text; a hidden element counts
//     as empty; the selector is standard CSS, not searched in iframes or shadow DOM
// R5  load, then a quiet network (at most 10 s), then up to 5 s for one element with text
// R6  30 seconds in total
// R7  what the browser cannot read gets the matching reason, no reading_method and no retry
// R8  value_too_long and the limit of 2,000 characters in the browser
// R9  the browser sends the User-Agent and Accept-Language of plain reading and follows redirects
// R10 a fresh browser context for each read
// R11 reading_method is set only together with a value, is never changed and is not shown by the API
// R12 reading_method is plain, browser or null
// R13 a migration marks the Watches that have a value or a Baseline "plain"
// R14 the worker reads one job at a time
// R15 a first Check completes while plain-check jobs are waiting
// R16 only the worker runs the new Debian image
// R17 the browser starts when first needed, stays running, is started again if it died, and is closed
//     on shutdown
// R18 the browser runs as an unprivileged user
// R19 our own error (a browser that cannot start or that crashes, a refused save) saves nothing and
//     the job stays queued
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { closePurgeClient, purgePlainQueue } from './alert-helpers.mjs';
import { assertStatus, request } from './auth-helpers.mjs';
import {
  BUSY, STEP_SHOP, addElement, assertReason, assertValue, browserProcesses, filled, killBrowser, later,
  mainBrowsers, newPath, outcomesOf, requestCount, requestsTo, scripted, setAnswers, setText,
  startBrowserStack, waitForResult, watchOn,
} from './browser-helpers.mjs';
import {
  FIRST, TRIES, assertNothingDead, closeDeadLetterClient, deadJobs, jobCount, waitForDeadLetter,
  withRefusedSave, withShortWait,
} from './dead-letter-helpers.mjs';
import {
  LONG_POLL_LEFTOVER, PLAIN_POLL_LEFTOVER, closeQueueClient, getWatch, html, sendJob,
  waitForQueueEmpty, watchRow, withServiceSettings, withShop, withWorkerStopped,
} from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, sleep, sql, trySql, waitFor } from './helpers.mjs';
import {
  closeSchedulerQueueClient, insertWatch, plainQueueCounts, sendPlainJob,
} from './scheduler-helpers.mjs';

let stack;
const started = () => (stack ??= startBrowserStack());
after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closeDeadLetterClient();
  closePurgeClient();
  await cleanup();
});

// A Pending Watch that has not been read yet, with no job on the queue.
const pendingWatch = (address) =>
  insertWatch({ status: 'pending', address, baseline: null, observed: null, due: null });

const recreateWorker = () => composeOk(['up', '-d', '--no-deps', '--force-recreate', 'worker'], { files: withShop() });

// Each case is read by the browser and must give its value.
async function assertBrowserValues(cases) {
  for (const { one, page, row } of await outcomesOf(cases)) {
    assertValue(row, one.value, 'browser', one.name);
    assert.equal(await requestCount(page.path), 2, `${one.name}: not one plain request and one browser load`);
  }
}

// Each case is tried plainly, then by the browser, and ends with its reason.
async function assertBrowserReasons(cases) {
  for (const { one, page, row } of await outcomesOf(cases)) {
    assertReason(row, one.reason, one.name);
    if (page.path) assert.equal(await requestCount(page.path), 2, `${one.name}: not one plain request and one browser load`);
  }
}

const one = (name, markup, value, selector) => ({ name, markup, value, selector });
const missing = (name, markup, selector, reason = 'element_not_found') => ({ name, markup, selector, reason });

// R1 -------------------------------------------------------------------------------------------------

test('[R1] an element that is missing, empty or duplicated until a script fixes it gives its value with reading_method "browser"', async () => {
  await started();
  await assertBrowserValues([
    one('no element', scripted('', addElement('19.99 EUR')), '19.99 EUR'),
    one('empty element', filled('19.99 EUR'), '19.99 EUR'),
    one('only spaces', scripted('<div id="t"> &nbsp; </div>', setText('19.99 EUR')), '19.99 EUR'),
    one('two elements', scripted('<p class="t">old</p><p class="t">new</p>', `document.querySelector('.t').remove();`), 'new', '.t'),
    // Only the page itself decides: a part of it that fails to load does not.
    one('a missing image', scripted('<img src="/no-such-image"><div id="t"></div>', setText('19.99 EUR')), '19.99 EUR'),
  ]);
});

// R2 and R3 ------------------------------------------------------------------------------------------

test('[R2] a page that a plain request can read gives that value with reading_method "plain" and is requested once', async () => {
  await started();
  // The browser would see another text.
  const results = await outcomesOf([
    { name: 'a normal page', markup: scripted('<div id="t">from the HTML</div>', setText('from the script')) },
  ]);
  const [{ page, row }] = results;
  assertValue(row, 'from the HTML', 'plain');
  assert.equal(await requestCount(page.path), 1);
});

test('[R3] 404, 410, 401, 403, 429, a challenge, 500, a refused connection and a too long value are saved after the plain request alone', async () => {
  await started();
  const markup = html('<p>no element here</p>');
  const status = (code, reason, headers) =>
    ({ name: `${code} ${reason}`, answers: [{ status: code, headers, body: markup }], reason });
  const results = await outcomesOf([
    status(404, 'page_gone'),
    status(410, 'page_gone'),
    status(401, 'blocked'),
    status(403, 'blocked'),
    status(429, 'blocked'),
    status(200, 'blocked', { 'cf-mitigated': 'challenge' }),
    status(500, 'unreachable'),
    { name: 'a refused connection', address: 'http://step-shop:9/page', reason: 'unreachable' },
    { name: 'too long', markup: html(`<div id="t">${'a'.repeat(2001)}</div>`), reason: 'value_too_long' },
    // The browser is there and would have been used.
    { name: 'the fallback', markup: filled('seen by the browser') },
  ]);
  const fallback = results.pop();
  assertValue(fallback.row, 'seen by the browser', 'browser', 'the fallback');
  for (const { one: { name, reason }, page, row } of results) {
    assertReason(row, reason, name);
    if (page.path) assert.equal(await requestCount(page.path), 1, `${name}: requested again`);
  }
});

// R4 -------------------------------------------------------------------------------------------------

// An empty #t, so that the plain request falls back, that the script fills with this HTML.
const rendered = (inner, attributes = '', head = '') =>
  scripted(`${head}<div id="t" ${attributes}></div>`,
    `document.getElementById('t').innerHTML = ${JSON.stringify(inner).replaceAll('<', '\\u003c')};`);

test('[R4] the value is the rendered visible text: hidden parts are left out, page styling shows', async () => {
  await started();
  await assertBrowserValues([
    one('hidden children', rendered(
      'Price <span style="display:none">was 25 </span><span style="visibility:hidden">secret </span>' +
      '<span hidden>old </span><style>b {}</style><script type="text/plain">x</script>19.99'), 'Price 19.99'),
    one('hidden by a style sheet', rendered('19<span class="gone">00</span>.99', '', '<style>.gone { display: none }</style>'), '19.99'),
    one('capitals from styling', rendered('in stock', 'style="text-transform:uppercase"'), 'IN STOCK'),
    one('transparent', rendered('19.99', 'style="opacity:0"'), '19.99'),
    one('off screen', rendered('19.99', 'style="position:absolute;left:-9999px"'), '19.99'),
  ]);
});

test('[R4] the browser value is cleaned like plain text: lines and blocks give one space, trimmed, without NUL', async () => {
  await started();
  await assertBrowserValues([
    one('blocks and br', rendered('<div>Price</div><div>19<br>99</div><ul><li>a</li><li>b</li></ul>'), 'Price 19 99 a b'),
    one('table cells', scripted('<table id="t"></table>',
      `document.getElementById('t').innerHTML = '<tr><td>x</td><td>y</td></tr><tr><td>z</td></tr>';`), 'x y z'),
    one('inline tags add none', rendered('<span>19</span><span>.99</span>'), '19.99'),
    one('kept spacing is collapsed', filled('\n\t  19.99    EUR \r\n ', 'style="white-space:pre"'), '19.99 EUR'),
    one('NUL', filled('19\u0000.99\u0000 EUR'), '19.99 EUR'),
    one('non-Latin text', filled('価格: 19,99 € ñ'), '価格: 19,99 € ñ'),
  ]);
});

test('[R4][R7] an element that is hidden is element_not_found, while a visible one is read', async () => {
  await started();
  const fill = setText('19.99');
  const visible = { name: 'visible', markup: filled('19.99') };
  const cases = [
    missing('display none', rendered('19.99', 'style="display:none"')),
    missing('visibility hidden', rendered('19.99', 'style="visibility:hidden"')),
    missing('hidden attribute', rendered('19.99', 'hidden')),
    missing('parent not displayed', scripted('<div style="display:none"><div id="t"></div></div>', fill)),
    missing('parent invisible', scripted('<div style="visibility:hidden"><div id="t"></div></div>', fill)),
    missing('only hidden text', rendered('<span style="display:none">19.99</span>')),
    // Plain reading would find nothing here either, so the browser decides.
    missing('hidden by a style sheet', rendered('19.99', 'class="gone"', '<style>.gone { display: none }</style>')),
  ];
  const [control] = await outcomesOf([visible]);
  assertValue(control.row, '19.99', 'browser', 'visible');
  await assertBrowserReasons(cases);
});

test('[R4][R7] a visible and a hidden element for one selector are several matches: element_not_found', async () => {
  await started();
  const both = (hidden) => `<p class="t">19.99</p><p class="t" ${hidden}>25.00</p>`;
  // The same two elements are read once the page has removed the hidden one.
  await assertBrowserValues([
    one('the hidden one removed', scripted(both('hidden'), `document.querySelector('.t[hidden]').remove();`), '19.99', '.t'),
  ]);
  await assertBrowserReasons([
    missing('the other not displayed', html(both('style="display:none"')), '.t'),
    missing('the other invisible', html(both('style="visibility:hidden"')), '.t'),
    missing('both added by a script', scripted('', `document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(both('hidden'))});`), '.t'),
  ]);
});

test('[R4][R7] the selector is standard CSS: no shadow DOM, no iframes, and one the browser rejects is element_not_found', async () => {
  await started();
  await assertBrowserValues([
    one('a CSS selector', scripted('<div class="box"></div>',
      `document.querySelector('.box').innerHTML = '<i>a</i><i>b</i>';`), 'b', 'div.box > i:nth-of-type(2)'),
  ]);
  await assertBrowserReasons([
    missing('in a shadow root', scripted('<div id="host"></div>',
      `document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div id="t">19.99</div>';`)),
    missing('in an iframe', scripted('<iframe></iframe>',
      `document.querySelector('iframe').srcdoc = '<div id="t">19.99</div>';`)),
    // The API accepts it, a browser does not know it.
    missing('a selector the browser rejects', scripted('<span></span>', `document.querySelector('span').textContent = 'zz';`),
      'span:contains("zz")'),
  ]);
});

// R5 and R6 ------------------------------------------------------------------------------------------

test('[R5] content that appears shortly after load is read: added, filled in, revealed or made unique', async () => {
  await started();
  await assertBrowserValues([
    one('added after 2 s', scripted('', later(2000, addElement('late'))), 'late'),
    one('filled after 4 s', scripted('<div id="t"></div>', later(4000, setText('late'))), 'late'),
    one('revealed after 2 s', scripted('<div id="t" style="display:none">late</div><div id="t"></div>',
      `document.querySelectorAll('#t')[1].remove(); ${later(2000, `document.getElementById('t').style.display = '';`)}`), 'late'),
    one('unique after 2 s', scripted('<p class="t">a</p><p class="t">b</p>', later(2000, `document.querySelector('.t').remove();`)), 'b', '.t'),
    // The first text that qualifies is the value.
    one('changing later', scripted('<div id="t"></div>', `${setText('first')} ${later(9000, setText('second'))}`), 'first'),
  ]);
});

test('[R5] the browser waits for a request that is still running, up to 10 seconds, before it looks', async () => {
  await started();
  const slow = await setAnswers([{ body: '8 s', delayMs: 8000 }]);
  await assertBrowserValues([
    one('a slow request', scripted('<div id="t"></div>',
      `fetch('/${slow.path}').then((r) => r.text()).then((text) => { document.getElementById('t').textContent = text; });`), '8 s'),
  ]);
});

test('[R5] the browser waits for the page to load, however long within its limit', async () => {
  await started();
  // Longer than the settle and the look together. A frame holds back "load", also once the browser
  // loads no images.
  const frame = await setAnswers([{ delayMs: 18_000 }]);
  await assertBrowserValues([
    one('filled on load', scripted(`<iframe src="/${frame.path}"></iframe><div id="t"></div>`,
      `addEventListener('load', () => { ${setText('loaded')} });`), 'loaded'),
  ]);
});

test('[R5] on a quiet page an element that never appears, or only after 12 seconds, ends as element_not_found', async () => {
  await started();
  await assertBrowserReasons([
    missing('never', html('<p>nothing</p>')),
    missing('after 12 s', scripted('', later(12_000, addElement('too late')))),
  ]);
});

test('[R5] a network that never goes quiet only ends the settle after 10 seconds; the look then lasts 5 more', async () => {
  await started();
  await assertBrowserValues([
    one('busy, filled at once', scripted('<div id="t"></div>', `${BUSY} ${setText('busy')}`), 'busy'),
    one('busy, added after 12.5 s', scripted('', `${BUSY} ${later(12_500, addElement('in the look'))}`), 'in the look'),
  ]);
  await assertBrowserReasons([
    missing('busy, added after 20 s', scripted('', `${BUSY} ${later(20_000, addElement('too late'))}`)),
  ]);
});

test('[R6] load, settle and look end after 30 seconds in total', async () => {
  await started();
  // The page loads after 24 s and never goes quiet. Without the total limit, the settle and the look
  // would last until about 39 s and find the element added at 33 s.
  const frame = await setAnswers([{ delayMs: 24_000 }]);
  await assertBrowserReasons([
    missing('slow and busy', scripted(`<iframe src="/${frame.path}"></iframe>`, `${BUSY} ${later(33_000, addElement('too late'))}`)),
  ]);
});

// R7 and R8 ------------------------------------------------------------------------------------------

// The plain request gets a page without the element, so that the browser tries; it gets `answer`.
const thenAnswer = (name, answer, reason) =>
  ({ name, answers: [{ body: html('<p>nothing</p>') }, answer], reason });

test('[R7] a status or challenge that only the browser gets gives its reason, with no reading_method and no retry', async () => {
  await started();
  // The element is there, so that the reason can only come from the answer.
  const body = html('<div id="t">19.99</div>');
  await assertBrowserReasons([
    thenAnswer('404', { status: 404, body }, 'page_gone'),
    thenAnswer('410', { status: 410, body }, 'page_gone'),
    thenAnswer('401', { status: 401, body }, 'blocked'),
    thenAnswer('403', { status: 403, body }, 'blocked'),
    thenAnswer('429', { status: 429, body }, 'blocked'),
    thenAnswer('a challenge', { headers: { 'cf-mitigated': 'challenge' }, body }, 'blocked'),
    thenAnswer('a challenge on 404', { status: 404, headers: { 'cf-mitigated': 'challenge' }, body }, 'blocked'),
    thenAnswer('500', { status: 500, body }, 'unreachable'),
  ]);
});

test('[R7][R6] a page that the browser cannot reach, or that has not loaded within 30 seconds, is unreachable', async () => {
  await started();
  const hanging = await setAnswers([{ hang: true }]);
  const loop = newPath();
  await setAnswers([{ body: html('<p>nothing</p>') }, { status: 302, headers: { location: `/${loop}` } }], loop);
  const cases = [
    thenAnswer('the connection breaks', { drop: true }, 'unreachable'),
    thenAnswer('no answer', { hang: true }, 'unreachable'),
    {
      name: 'a part that never loads', reason: 'unreachable',
      markup: html(`<p>nothing</p><iframe src="/${hanging.path}"></iframe>`),
    },
    { name: 'a redirect loop', reason: 'unreachable', address: `${STEP_SHOP}/${loop}` },
  ];
  for (const { one: { name, reason }, page, row } of await outcomesOf(cases)) {
    assertReason(row, reason, name);
    // A browser may ask again by itself after a broken connection.
    if (page.path) assert.ok((await requestCount(page.path)) >= 2, `${name}: the browser was not tried`);
  }
  assert.ok((await requestCount(loop)) > 2, 'the browser did not follow the redirects');
});

test('[R7] when the browser finds none or several elements, or no text, the reason is element_not_found', async () => {
  await started();
  await assertBrowserReasons([
    missing('none', html('<p>nothing</p>')),
    // None in the HTML, so that the plain request falls back.
    missing('several', scripted('', `document.body.insertAdjacentHTML('beforeend', '<p class="t">a</p><p class="t">b</p>');`), '.t'),
    missing('only spaces', filled('   \n ')),
    missing('removed by the page', scripted('<p class="t">a</p><p class="t">b</p>',
      `document.querySelectorAll('.t').forEach((element) => element.remove());`), '.t'),
  ]);
});

test('[R8] in the browser, 2,000 characters give the value and 2,001 give value_too_long, counted in code points', async () => {
  await started();
  const emoji = '\u{1F600}'.repeat(2000);
  await assertBrowserValues([
    one('2000 letters', filled('a'.repeat(2000)), 'a'.repeat(2000)),
    one('2000 emoji', filled(emoji), emoji),
    one('2000 after cleaning', filled(`  \n ${'a'.repeat(2000)} \n  `, 'style="white-space:pre"'), 'a'.repeat(2000)),
  ]);
  await assertBrowserReasons([
    missing('2001 letters', filled('a'.repeat(2001)), undefined, 'value_too_long'),
    missing('2001 emoji', filled('\u{1F600}'.repeat(2001)), undefined, 'value_too_long'),
  ]);
});

// R9 and R10 -----------------------------------------------------------------------------------------

test('[R9] the browser sends the User-Agent and Accept-Language of the plain request, and follows redirects', async () => {
  await started();
  const target = await setAnswers([{ body: filled('moved here') }]);
  const from = await setAnswers([{ status: 302, headers: { location: `/${target.path}` } }]);
  // The first request of the target is the plain one, which reads it as empty.
  const { id } = await watchOn(from.address);
  assertValue(await waitForResult(id), 'moved here', 'browser');
  await waitForQueueEmpty();
  assert.equal(await requestCount(from.path), 2);
  const seen = await requestsTo(target.path);
  assert.equal(seen.length, 2);
  const [plain, browser] = seen.map(({ headers }) => headers);
  assert.equal(browser['user-agent'], plain['user-agent']);
  assert.equal(browser['accept-language'], plain['accept-language']);
});

test('[R10] each browser read starts without the cookies and storage of earlier ones', async () => {
  await started();
  const page = await setAnswers([{
    headers: { 'set-cookie': 'visited=yes; Path=/; Max-Age=3600' },
    // A cookie of the script's own: that of the answer is there on the first read too.
    body: scripted('<div id="t"></div>', `
      const seen = localStorage.getItem('seen') || document.cookie.includes('script-seen');
      localStorage.setItem('seen', 'yes');
      document.cookie = 'script-seen=yes; path=/; max-age=3600';
      document.getElementById('t').textContent = seen ? 'kept from before' : 'fresh';`),
  }]);
  for (const read of [1, 2]) {
    const { id } = await watchOn(page.address);
    assertValue(await waitForResult(id), 'fresh', 'browser', `read ${read}`);
  }
  await waitForQueueEmpty();
  const seen = await requestsTo(page.path);
  assert.equal(seen.length, 4);
  for (const { headers } of seen) assert.equal(headers.cookie, undefined, 'a cookie was kept');
});

// R11 and R12 ----------------------------------------------------------------------------------------

test('[R11] a repeated job changes neither the value nor the method, and the API does not show the method', async () => {
  await started();
  const results = await outcomesOf([
    { name: 'browser', markup: filled('first') },
    { name: 'plain', markup: html('<div id="t">first</div>') },
  ]);
  for (const [index, method] of ['browser', 'plain'].entries()) {
    const { session, id, page } = results[index];
    assertValue(results[index].row, 'first', method, method);
    // Now the other method would be the one that reads it.
    await setAnswers([{ body: method === 'browser' ? html('<div id="t">second</div>') : filled('second') }], page.path);
    await sendJob(id);
    await waitForQueueEmpty();
    assertValue(await watchRow(id), 'first', method, `${method} after a second job`);
    assert.equal(await requestCount(page.path), 0, `${method}: the page was read again`);

    const headers = { authorization: `Bearer ${session.accessToken}` };
    const answers = [
      await getWatch(session, id),
      await request('GET', '/watches', { headers }),
      await request('POST', `/watches/${id}/confirm`, { headers }),
    ];
    for (const answer of answers) {
      assertStatus(answer, 200, `${method} Watch`);
      assert.doesNotMatch(answer.text, /reading_?method/i);
    }
    const row = await watchRow(id);
    assert.deepEqual([row.status, row.baseline, row.reading_method], ['active', 'first', method]);
  }
});

test('[R12][R11] reading_method is null before a value and accepts only plain, browser or null', async () => {
  await started();
  const id = await pendingWatch(`${STEP_SHOP}/${newPath()}`);
  const row = await watchRow(id);
  assert.ok('reading_method' in row, 'watches has no reading_method column');
  assert.equal(row.reading_method, null);
  const update = (value) => trySql(`update watches set reading_method = ${value} where id = '${id}'`);
  for (const value of ["'plain'", "'browser'", 'null']) {
    const result = await update(value);
    assert.equal(result.code, 0, `${value} was refused: ${result.output}`);
  }
  for (const value of ["''", "'Plain'", "'BROWSER'", "'other'"]) {
    assert.notEqual((await update(value)).code, 0, `${value} was accepted`);
  }
});

// R14, R15 and R16 -----------------------------------------------------------------------------------

test('[R14] the worker handles one job at a time: a slow page delays the next one', async () => {
  await started();
  const pages = [];
  for (let count = 0; count < 2; count += 1) pages.push(await setAnswers([{ body: html('<p>nothing</p>') }]));
  const ids = [];
  await withWorkerStopped(async () => {
    for (const page of pages) ids.push((await watchOn(page.address)).id);
  });
  for (const id of ids) assertReason(await waitForResult(id), 'element_not_found');
  await waitForQueueEmpty();
  const reads = await Promise.all(pages.map((page) => requestsTo(page.path)));
  assert.deepEqual(reads.map((seen) => seen.length), [2, 2]);
  // Either may go first. The second starts only after the first has waited for its element.
  const [first, second] = reads.sort((a, b) => a[0].at - b[0].at);
  assert.ok(second[0].at - first[1].at >= 5000, `the second job started ${second[0].at - first[1].at} ms into the first`);
});

test('[R15] a first Check that needs the browser completes while plain-check jobs are waiting', async () => {
  await started();
  const others = ['scheduler', 'check-worker'];
  await composeOk(['stop', ...others], { files: withShop() });
  try {
    await sleep(PLAIN_POLL_LEFTOVER);
    await purgePlainQueue();
    for (let count = 0; count < 20; count += 1) {
      await sendPlainJob({ watchId: randomUUID(), dueAt: new Date().toISOString() });
    }
    const [{ row }] = await outcomesOf([{ name: 'first Check', markup: filled('ahead of the others') }]);
    assertValue(row, 'ahead of the others', 'browser');
    await waitFor('20 jobs still waiting', async () => (await plainQueueCounts()).waiting === 20, 30_000);
  } finally {
    await purgePlainQueue();
    await composeOk(['start', ...others], { files: withShop() });
  }
});

test('[R16] the worker runs Debian with Node 24, and the API keeps its Alpine image', async () => {
  await started();
  const release = async (service) =>
    (await composeOk(['exec', '-T', service, 'cat', '/etc/os-release'], { files: withShop() })).stdout;
  assert.match(await release('worker'), /^ID=debian$/m);
  const node = await composeOk(['exec', '-T', 'worker', 'node', '--version'], { files: withShop() });
  assert.match(node.stdout, /^v24\./);
  assert.match(await release('api'), /^ID=alpine$/m);
});

// R17 and R18 ----------------------------------------------------------------------------------------

async function assertRead(markup, value, method) {
  const [{ row }] = await outcomesOf([{ name: value, markup }]);
  assertValue(row, value, method, value);
}

test('[R17][R18] the browser starts when first needed, runs unprivileged, stays running and is started again after it died', async () => {
  await started();
  await waitForQueueEmpty();
  await recreateWorker();
  await sleep(LONG_POLL_LEFTOVER);
  await assertRead(html('<div id="t">plain</div>'), 'plain', 'plain');
  assert.deepEqual(await browserProcesses(), [], 'a browser runs although none was needed');

  await assertRead(filled('one'), 'one', 'browser');
  const processes = await browserProcesses();
  const [browser, ...more] = mainBrowsers(processes);
  assert.ok(browser, 'no browser stayed running');
  assert.equal(more.length, 0, 'more than one browser runs');
  for (const { uids, args } of processes) {
    assert.ok(!uids.includes(0), `a browser process runs as root: ${args.slice(0, 200)}`);
  }

  await assertRead(filled('two'), 'two', 'browser');
  assert.deepEqual(mainBrowsers(await browserProcesses()).map(({ pid }) => pid), [browser.pid], 'the browser was replaced');

  await killBrowser();
  await waitFor('the browser to be gone', async () => (await browserProcesses()).length === 0, 30_000);
  await assertRead(filled('three'), 'three', 'browser');
  assert.notEqual(mainBrowsers(await browserProcesses())[0]?.pid, browser.pid);
});

test('[R17] a worker with a running browser exits cleanly on shutdown', async () => {
  await started();
  await assertRead(filled('before the stop'), 'before the stop', 'browser');
  assert.ok((await browserProcesses()).length > 0, 'no browser is running');
  await withWorkerStopped(async () => {
    const { State } = await inspect('worker');
    // 137 would mean that it had to be killed.
    assert.deepEqual([State.Status, State.ExitCode], ['exited', 0]);
  });
});

// R19 ------------------------------------------------------------------------------------------------

test('[R19] a browser that cannot start saves nothing and the job stays queued until it is set aside, while plain reading goes on', async () => {
  await started();
  await waitForQueueEmpty();
  try {
    // Playwright looks for its browsers here, so there is none to start.
    await withServiceSettings('worker', { PLAYWRIGHT_BROWSERS_PATH: '/nonexistent' }, async () => {
      await withShortWait(FIRST, async () => {
        await assertRead(html('<div id="t">no browser needed</div>'), 'no browser needed', 'plain');
        const page = await setAnswers([{ body: filled('19.99') }]);
        const id = await pendingWatch(page.address);
        const before = await watchRow(id);
        await sendJob(id);
        await waitForDeadLetter(FIRST);
        assert.deepEqual(await deadJobs(FIRST), [{ watchId: id }]);
        assert.equal(await requestCount(page.path), TRIES, 'not one plain request for each delivery');
        assert.deepEqual(await watchRow(id), before, 'something was saved');
        assert.deepEqual([before.observed_value, before.failure_reason, before.reading_method], [null, null, null]);
      });
    });
  } finally {
    await recreateWorker();
    await sleep(LONG_POLL_LEFTOVER);
  }
  await assertRead(filled('the browser is back'), 'the browser is back', 'browser');
});

test('[R19][R17] a browser that crashes during a read saves nothing, and the job comes back and is read by a new one', async () => {
  await started();
  await waitForQueueEmpty();
  // A long enough wait that the job is not given out again while it is being read.
  await withShortWait(FIRST, async () => {
    // The browser stays busy for 12 s, which leaves time to kill it.
    const page = await setAnswers([{ body: scripted('<div id="t"></div>', `${BUSY} ${later(12_000, setText('19.99'))}`) }]);
    const id = await pendingWatch(page.address);
    await sendJob(id);
    await waitFor('the browser to load the page', async () => (await requestCount(page.path)) === 2, 60_000);
    await killBrowser();
    await sleep(3000);
    const row = await watchRow(id);
    assert.deepEqual([row.observed_value, row.failure_reason, row.reading_method], [null, null, null]);
    assert.equal(await jobCount(FIRST), 1, 'the job is not on the queue');
    assertValue(await waitForResult(id), '19.99', 'browser');
    await waitForQueueEmpty();
    assert.equal(await requestCount(page.path), 4);
    await assertNothingDead(FIRST);
  }, 20);
});

for (const column of ['observed_value', 'reading_method']) {
  test(`[R11][R19] when saving ${column} goes wrong, neither the value nor the method is saved`, async () => {
    await started();
    await waitForQueueEmpty();
    const page = await setAnswers([{ body: filled('19.99') }]);
    const id = await pendingWatch(page.address);
    assert.ok('reading_method' in (await watchRow(id)), 'watches has no reading_method column');
    await withShortWait(FIRST, async () => {
      const refusal = { table: 'watches', event: 'update', when: `new.id = '${id}' and new.${column} is distinct from old.${column}` };
      await withRefusedSave(refusal, async () => {
        const before = await watchRow(id);
        await sendJob(id);
        await waitForDeadLetter(FIRST);
        assert.deepEqual(await watchRow(id), before, 'something was saved');
      });
    });
  });
}

// R13 ------------------------------------------------------------------------------------------------

// Kept last: it takes the schema back and forth.
const TYPEORM = (command) =>
  composeOk(['run', '--rm', '--no-deps', 'migrate', 'npx', 'typeorm', command, '-d', 'dist/database/data-source.js'],
    { files: withShop() });
const hasColumn = async () => (await sql(`select 1 from information_schema.columns
  where table_schema = 'public' and table_name = 'watches' and column_name = 'reading_method'`)).length === 1;

test('[R13] the migration marks existing Watches with a value or a Baseline "plain", and no others', async () => {
  await started();
  assert.ok(await hasColumn(), 'watches has no reading_method column');
  // Back to the schema before the column, past any migration of a later ticket.
  for (let reverted = 0; reverted < 10 && (await hasColumn()); reverted += 1) await TYPEORM('migration:revert');
  assert.ok(!(await hasColumn()), 'reverting the migrations did not remove reading_method');
  const ids = {};
  try {
    const old = (changes) => insertWatch({ due: null, baseline: null, observed: null, ...changes });
    ids.pendingWithValue = await old({ status: 'pending', observed: '1' });
    ids.active = await old({ status: 'active', baseline: '2', observed: '2' });
    ids.broken = await old({ status: 'broken', baseline: '3', observed: '3' });
    ids.baselineOnly = await old({ status: 'active', baseline: '4' });
    ids.pendingUnread = await old({ status: 'pending' });
    ids.pendingFailed = await old({ status: 'pending' });
    await sql(`update watches set failure_reason = 'page_gone' where id = '${ids.pendingFailed}'`);
  } finally {
    await TYPEORM('migration:run');
  }
  const methods = {};
  for (const [name, id] of Object.entries(ids)) methods[name] = (await watchRow(id)).reading_method;
  assert.deepEqual(methods, {
    pendingWithValue: 'plain', active: 'plain', broken: 'plain', baselineOnly: 'plain',
    pendingUnread: null, pendingFailed: null,
  });
});

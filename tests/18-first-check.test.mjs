// A first Check reads the value with a plain request (ticket #56), through the API, the queue
// and the worker, all running in the Compose stack, with a fake shop that the tests control.
//
// R1  Create Watch queues one job {"watchId"} on the first-check queue, after the Watch is saved
// R2  Get Watch shows the observed value while the Watch is still Pending
// R3  the selector must match exactly one element
// R4  the text loses script and style content, <br> and block elements give spaces, whitespace
//     collapses, and the text is trimmed
// R5  the result is stored only if the Watch is still Pending and has no value
// R6  a page problem leaves the value empty, deletes the job and is not retried
// R7  our own error leaves the job on the queue, to be delivered again
// R8  the plain request: browser User-Agent, redirects, the charset of the answer
// R9  the API and the worker refuse to start without a valid FIRST_CHECK_QUEUE_URL
// R12 when the job cannot be queued, Create Watch fails with 500 and does not hang
// R10 the queue exists again after LocalStack restarts, and the first Check works after it
// R11 the one-command start runs the worker and has the queue ready
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { TEST_MODE, byId, request } from './auth-helpers.mjs';
import {
  cleanup, composeOk, inspect, logs, sleep, sql, waitFor, waitForHealth,
} from './helpers.mjs';
import {
  closeQueueClient, createWatchOn, getWatch, html, newSession, peekJobBodies, queueAttributes, queueCounts,
  LONG_POLL_LEFTOVER, queueUrl, sendJob, setPage, shopRequests, startFirstCheckStack,
  waitForQueueEmpty, waitForValue, watchRow, withServiceSettings, withShop, withWorkerStopped,
} from './first-check-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());
after(async () => {
  closeQueueClient();
  await cleanup();
});

// Creates a Watch on a new page, waits for its job to be handled and returns what it shows.
async function readOnce(session, page, selector = '#t', options = {}) {
  const shop = await setPage(page, options);
  const id = await createWatchOn(session, shop.address, selector);
  return { id, shop };
}

// For jobs that must end with no value: waits until the queue is empty, then looks at the Watch.
async function assertNoValue(session, id) {
  await waitForQueueEmpty();
  const row = await watchRow(id);
  assert.ok(row, 'the Watch is gone');
  assert.equal(row.status, 'pending');
  assert.equal(row.observed_value, null);
  const answer = await getWatch(session, id);
  assert.equal(answer.body.status, 'pending');
  assert.equal(answer.body.observedValue, null);
}

// Sets one page per case, creates a Watch for each, and returns the value each one gets.
async function valuesOf(cases) {
  // A User for each case, so that a later limit on Watches per User does not matter.
  const watches = [];
  for (const [name, page, selector, options] of cases) {
    const session = await newSession();
    watches.push([name, session, await readOnce(session, page, selector, options)]);
  }
  const values = {};
  for (const [name, session, { id }] of watches) values[name] = (await waitForValue(session, id)).observedValue;
  return values;
}

const expected = (cases) => Object.fromEntries(cases.map(([name, , , , value]) => [name, value]));
const caseOf = (name, markup, value, selector = '#t', options) => [name, html(markup), selector, options, value];
const run = (cases) => valuesOf(cases.map(([name, page, selector, options]) => [name, page, selector, options]));

test('[R11] the one-command start runs the worker and has the first-check queue ready', async () => {
  await started();
  const worker = await inspect('worker');
  assert.equal(worker.State.Status, 'running');
  const url = await queueUrl();
  assert.match(url, /first-check$/);
  const attributes = await queueAttributes();
  assert.equal(attributes.VisibilityTimeout, '120');
});

test('[R1][R11] with the worker stopped, a new Watch is already Pending in the database when exactly one {"executionId","attempt"} job of its first-check job is on first-check, and starting the worker gives it a value', async () => {
  await started();
  const session = await newSession();
  const shop = await setPage(html('<span id="t">19.99 EUR</span>'));
  let id;
  await withWorkerStopped(async () => {
    id = await createWatchOn(session, shop.address);
    // The queue held nothing before, so it now holds exactly the job of this Watch.
    assert.deepEqual(await queueCounts(), { waiting: 1, inFlight: 0, delayed: 0 });
    const [job] = (await peekJobBodies()).map((body) => JSON.parse(body));
    assert.deepEqual(Object.keys(job).sort(), ['attempt', 'executionId']);
    assert.equal(job.attempt, 1);
    assert.deepEqual(await sql(`select j.task_id || ' ' || (j.params ->> 'watchId') || ' ' || e.status
      from job_executions e join jobs j on j.id = e.job_id where e.id = '${job.executionId}'`), [`first-check ${id} queued`]);
    const row = await watchRow(id);
    assert.ok(row, 'the job is on the queue before the Watch is saved');
    assert.equal(row.status, 'pending');
    assert.equal(row.observed_value, null);
    // Nobody handled it while the worker was stopped.
    assert.equal((await shopRequests(shop.path)).length, 0);
  });
  const watch = await waitForValue(session, id);
  assert.equal(watch.observedValue, '19.99 EUR');
  assert.equal(watch.status, 'pending');
  await waitForQueueEmpty();
});

test('[R2] Get Watch shows status "pending" and the value of the element, polled like the extension does', async () => {
  await started();
  const session = await newSession();
  const { id } = await readOnce(session, html('<p>Price: <span id="t">19.99 EUR</span></p>'));
  const watch = await waitForValue(session, id);
  assert.equal(watch.id, id);
  assert.equal(watch.status, 'pending');
  assert.equal(watch.observedValue, '19.99 EUR');
  assert.equal((await watchRow(id)).status, 'pending');
  await waitForQueueEmpty();
});

test('[R2] each Watch shows the value of its own page', async () => {
  await started();
  const session = await newSession();
  const first = await readOnce(session, html('<span id="t">first</span>'));
  const second = await readOnce(session, html('<span id="t">second</span>'));
  assert.equal((await waitForValue(session, first.id)).observedValue, 'first');
  assert.equal((await waitForValue(session, second.id)).observedValue, 'second');
});

test('[R3] a selector that matches 0 or 2 or more elements leaves no value and the job is gone, while a selector that matches one is read', async () => {
  await started();
  const session = await newSession();
  const shop = await setPage(html(
    '<p class="price">1</p><p class="price">2</p><p id="one">3</p><div class="a"><span class="a">x</span></div>',
  ));
  const bad = {};
  for (const [name, selector] of [
    ['matches 2', '.price'],
    ['matches 0', '.nothing'],
    ['matches itself and a child', '.a'],
  ]) {
    bad[name] = await createWatchOn(session, shop.address, selector);
  }
  const good = await createWatchOn(session, shop.address, '#one');
  assert.equal((await waitForValue(session, good)).observedValue, '3');
  await waitForQueueEmpty();
  for (const [name, id] of Object.entries(bad)) {
    const row = await watchRow(id);
    assert.equal(row.observed_value, null, `the selector that ${name} has a value`);
    assert.equal(row.status, 'pending');
  }
});

test('[R3] the selector is read the way a browser builds the page: a table gets its implied tbody', async () => {
  await started();
  const values = await run([
    caseOf('with tbody', '<table><tr><td>19.99</td></tr></table>', '19.99', 'table > tbody > tr > td'),
  ]);
  assert.deepEqual(values, { 'with tbody': '19.99' });
});

// R4: what each kind of content turns into.
const BLOCK_TAGS = [
  'address', 'article', 'aside', 'blockquote', 'dd', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'ul',
];

test('[R4] <br> and every block element give a space, and a void <hr> too', async () => {
  await started();
  const cases = [
    caseOf('br', '<div id="t">19<br>99</div>', '19 99'),
    caseOf('self-closing br', '<div id="t">19<br/>99</div>', '19 99'),
    caseOf('hr', '<div id="t">19<hr>99</div>', '19 99'),
    ...BLOCK_TAGS.map((tag) => caseOf(tag, `<div id="t">a<${tag}>b</${tag}>c</div>`, 'a b c')),
    caseOf('table parts', '<table id="t"><caption>a</caption><thead><tr><th>b</th></tr></thead>' +
      '<tbody><tr><td>c</td><td>d</td></tr></tbody><tfoot><tr><td>e</td></tr></tfoot></table>', 'a b c d e'),
    caseOf('table without tbody', '<table id="t"><tr><td>x</td><td>y</td></tr></table>', 'x y'),
    caseOf('nested divs', '<div id="t"><div>Price</div><div>19.99</div></div>', 'Price 19.99'),
  ];
  assert.deepEqual(await run(cases), expected(cases));
});

test('[R4] inline tags and comments add no space', async () => {
  await started();
  const cases = [
    caseOf('spans', '<div id="t"><span>19</span><span>.99</span></div>', '19.99'),
    caseOf('mixed inline', '<div id="t"><b>1</b><i>9</i><a href="#">.</a><em>9</em><small>9</small></div>', '19.99'),
    caseOf('comment', '<div id="t">19<!-- hidden -->.99</div>', '19.99'),
    caseOf('the element itself is inline', '<span id="t">19.99</span>', '19.99'),
  ];
  assert.deepEqual(await run(cases), expected(cases));
});

test('[R4] script and style content is removed, anywhere inside the element', async () => {
  await started();
  const cases = [
    caseOf('script', '<div id="t">Price <script>var secret = 1;</script>19.99</div>', 'Price 19.99'),
    caseOf('style', '<div id="t">Price <style>.a { color: red }</style>19.99</div>', 'Price 19.99'),
    caseOf('nested', '<div id="t"><p>Price<script>var x = "never";</script></p><div><style>p{}</style>19.99</div></div>',
      'Price 19.99'),
    caseOf('with attributes', '<div id="t">19.99<script type="module" src="x.js">late()</script></div>', '19.99'),
  ];
  assert.deepEqual(await run(cases), expected(cases));
});

test('[R4] all whitespace collapses to one space, the non-breaking space too, and the text is trimmed', async () => {
  await started();
  const cases = [
    caseOf('spaces tabs newlines', '<div id="t">\n   \t 19.99 \r\n\t  EUR \n</div>', '19.99 EUR'),
    caseOf('entity nbsp', '<div id="t">&nbsp;&nbsp;19.99&nbsp;&nbsp; EUR&nbsp;</div>', '19.99 EUR'),
    caseOf('character nbsp', '<div id="t"> 19.99  EUR </div>', '19.99 EUR'),
    caseOf('other unicode spaces', '<div id="t"> 19.99  EUR　</div>', '19.99 EUR'),
    caseOf('only inside', '<div id="t"><span> a </span><span> b </span></div>', 'a b'),
    caseOf('non-Latin text is kept', '<div id="t">価格: 19,99 € ñ</div>', '価格: 19,99 € ñ'),
  ];
  assert.deepEqual(await run(cases), expected(cases));
});

// The parser already drops NUL, so this only guards against a NUL reaching the database. It is not
// counted as a test of the removal itself.
test('[R4] a page with NUL characters still gives a value that can be stored', async () => {
  await started();
  const session = await newSession();
  const { id } = await readOnce(session, html('<div id="t">19\u0000.9\u00009 EUR</div>'));
  const watch = await waitForValue(session, id);
  assert.equal(watch.observedValue, '19.99 EUR');
  assert.equal((await watchRow(id)).observed_value, '19.99 EUR');
});

test('[R4] text that is empty after cleaning leaves no value and the job is gone', async () => {
  await started();
  const session = await newSession();
  const empty = [
    html('<div id="t"></div>'),
    html('<div id="t"> &nbsp; \n </div>'),
    html('<div id="t"><script>only();</script><style>p{}</style><br></div>'),
  ];
  const ids = [];
  for (const page of empty) ids.push((await readOnce(session, page)).id);
  const good = await readOnce(session, html('<div id="t">ok</div>'));
  assert.equal((await waitForValue(session, good.id)).observedValue, 'ok');
  await waitForQueueEmpty();
  for (const id of ids) assert.equal((await watchRow(id)).observed_value, null);
});

test('[R6] a 404 or 500 page, even one that holds the element, leaves no value, is read once and the job is gone', async () => {
  await started();
  const session = await newSession();
  const page = html('<div id="t">19.99</div>');
  const ids = {};
  const paths = {};
  for (const status of [404, 500, 403]) {
    const shop = await setPage(page, { status });
    paths[status] = shop.path;
    ids[status] = await createWatchOn(session, shop.address);
  }
  const good = await readOnce(session, page);
  assert.equal((await waitForValue(session, good.id)).observedValue, '19.99');
  await waitForQueueEmpty();
  for (const status of Object.keys(ids)) {
    assert.equal((await watchRow(ids[status])).observed_value, null, `the ${status} page gave a value`);
    assert.equal((await shopRequests(paths[status])).length, 1, `the ${status} page was not read exactly once`);
  }
});

test('[R6] a page that does not exist on the shop leaves no value', async () => {
  await started();
  const session = await newSession();
  const id = await createWatchOn(session, `http://fake-shop:8080/missing-${randomUUID()}`);
  await assertNoValue(session, id);
});

test('[R6] a host that cannot be reached leaves no value, with no retry, and the next Watch is read', async () => {
  await started();
  const session = await newSession();
  const refused = await createWatchOn(session, `http://fake-shop:9/${randomUUID()}`);
  const unknown = await createWatchOn(session, `http://no-such-host-${randomUUID()}.invalid/page`);
  const good = await readOnce(session, html('<div id="t">after</div>'));
  assert.equal((await waitForValue(session, good.id)).observedValue, 'after');
  await assertNoValue(session, refused);
  await assertNoValue(session, unknown);
});

test('[R8] the plain request sends a browser User-Agent and asks for HTML in English', async () => {
  await started();
  const session = await newSession();
  const { id, shop } = await readOnce(session, html('<div id="t">19.99</div>'));
  await waitForValue(session, id);
  const [seen] = await shopRequests(shop.path);
  assert.ok(seen, 'the shop saw no request');
  assert.match(seen.headers['user-agent'], /^Mozilla\/5\.0 \(.*\) .*Chrome\/\d+/);
  assert.doesNotMatch(seen.headers['user-agent'], /Headless|node|undici|bot/i);
  assert.match(seen.headers.accept, /text\/html/);
  assert.match(seen.headers['accept-language'], /^en/i);
});

test('[R8] redirects are followed', async () => {
  await started();
  const session = await newSession();
  const target = await setPage(html('<div id="t">moved here</div>'));
  const from = await setPage('', { status: 302, headers: { location: `/${target.path}` } });
  const id = await createWatchOn(session, from.address);
  assert.equal((await waitForValue(session, id)).observedValue, 'moved here');
  assert.equal((await shopRequests(from.path)).length, 1);
  assert.equal((await shopRequests(target.path)).length, 1);
});

test('[R8] the answer is decoded with the charset of its Content-Type, and as UTF-8 without one', async () => {
  await started();
  const cases = [
    caseOf('latin1 header', '<div id="t">café £5</div>', 'café £5', '#t',
      { contentType: 'text/html; charset=ISO-8859-1', encoding: 'latin1' }),
    caseOf('no charset', '<div id="t">café €5</div>', 'café €5', '#t', { contentType: 'text/html' }),
    caseOf('utf-8 header', '<div id="t">café €5</div>', 'café €5', '#t', { contentType: 'text/html; charset=utf-8' }),
  ];
  assert.deepEqual(await run(cases), expected(cases));
});

test('[R5] a value already there is kept, an Active Watch and a deleted Watch are left alone, and the worker goes on to the next job', async () => {
  await started();
  const session = await newSession();
  const page = html('<div id="t">from the page</div>');
  const ids = {};
  await withWorkerStopped(async () => {
    for (const name of ['kept', 'active', 'gone', 'next']) ids[name] = (await readOnce(session, page)).id;
    await sql(`update watches set observed_value = 'set before' where ${byId(ids.kept)}`);
    await sql(`update watches set status = 'active' where ${byId(ids.active)}`);
    await sql(`delete from watches where ${byId(ids.gone)}`);
  });
  // The Watch that is still Pending without a value does get the value, so the worker is working.
  assert.equal((await waitForValue(session, ids.next)).observedValue, 'from the page');
  await waitForQueueEmpty();
  const kept = await watchRow(ids.kept);
  assert.equal(kept.observed_value, 'set before');
  assert.equal(kept.status, 'pending');
  const active = await watchRow(ids.active);
  assert.equal(active.status, 'active');
  assert.equal(active.observed_value, null);
  assert.equal(await watchRow(ids.gone), undefined);
});

test('[R5] a second job for a Watch that has its value does not overwrite it, even though the page changed', async () => {
  await started();
  const session = await newSession();
  const { id, shop } = await readOnce(session, html('<div id="t">old</div>'));
  assert.equal((await waitForValue(session, id)).observedValue, 'old');
  await waitForQueueEmpty();
  await setPage(html('<div id="t">new</div>'), { path: shop.path });
  await sendJob(id);
  // The page really shows the new value to a Watch that has none.
  const fresh = await createWatchOn(session, shop.address);
  assert.equal((await waitForValue(session, fresh)).observedValue, 'new');
  await waitForQueueEmpty();
  const row = await watchRow(id);
  assert.equal(row.observed_value, 'old');
  assert.equal(row.status, 'pending');
});

test('[R7] when our own error stops the job, it stays on the queue and is delivered again after 2 minutes, which then gives the value', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(html('<div id="t">19.99 EUR</div>'));
  const name = `boom_${randomUUID().replaceAll('-', '')}`;
  let id;
  await withWorkerStopped(async () => {
    id = await createWatchOn(session, page.address);
    // Saving the value fails for this Watch only.
    await sql(
      `create function ${name}() returns trigger language plpgsql as $$ begin ` +
        `if new.id = '${id}' then raise exception 'saving fails on purpose'; end if; return new; end $$; ` +
      `create trigger ${name} before update on watches for each row execute function ${name}();`,
    );
  });
  try {
    await waitFor('the worker to read the page', async () => (await shopRequests(page.path)).length >= 1, 60_000);
    await sleep(8000);
    const counts = await queueCounts();
    assert.equal(counts.waiting + counts.inFlight, 1, `the job is not on the queue: ${JSON.stringify(counts)}`);
    assert.equal((await watchRow(id)).observed_value, null);
  } finally {
    await sql(`drop trigger ${name} on watches; drop function ${name}();`);
  }
  assert.equal((await waitForValue(session, id, 240_000)).observedValue, '19.99 EUR');
  await waitForQueueEmpty();
});

// R9: bad settings. The service must name the setting and never do its work.
const HAS_STARTED = /Nest application successfully started/;
const restoreApi = async () => {
  await withServiceSettings('api', TEST_MODE, () => waitForHealth(200));
};

for (const [name, value] of [['missing', null], ['empty', ''], ['not an address', 'not a queue address']]) {
  test(`[R9] the API refuses to start when FIRST_CHECK_QUEUE_URL is ${name}`, async () => {
    await started();
    try {
      await withServiceSettings('api', { ...TEST_MODE, FIRST_CHECK_QUEUE_URL: value }, async () => {
        await waitFor('the API to name the setting', async () => {
          const output = await logs('api');
          assert.ok(!HAS_STARTED.test(output), 'the API started with a bad FIRST_CHECK_QUEUE_URL');
          return output.includes('FIRST_CHECK_QUEUE_URL');
        }, 60_000);
        await sleep(5000);
        assert.ok(!HAS_STARTED.test(await logs('api')), 'the API started with a bad FIRST_CHECK_QUEUE_URL');
      });
    } finally {
      await restoreApi();
    }
    // With the setting back, the API serves again.
    assert.equal((await getWatch(await newSession(), randomUUID())).status, 404);
  });
}

for (const [name, value] of [['missing', null], ['not an address', 'not a queue address']]) {
  test(`[R9] the worker refuses to start when FIRST_CHECK_QUEUE_URL is ${name}, and takes no job`, async () => {
    await started();
    const session = await newSession();
    const page = await setPage(html('<div id="t">19.99</div>'));
    let id;
    try {
      await waitForQueueEmpty();
      await withServiceSettings('worker', { FIRST_CHECK_QUEUE_URL: value }, async () => {
        // The old worker may have left a long poll open on the queue, which would take the job.
        await sleep(LONG_POLL_LEFTOVER);
        await waitFor('the worker to name the setting', async () => (await logs('worker')).includes('FIRST_CHECK_QUEUE_URL'), 60_000);
        id = await createWatchOn(session, page.address);
        await sleep(10_000);
        assert.equal((await watchRow(id)).observed_value, null, 'the worker handled a job');
        assert.equal((await shopRequests(page.path)).length, 0, 'the worker read a page');
        assert.equal((await queueCounts()).waiting, 1, 'the job is not waiting on the queue');
      });
    } finally {
      await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'worker'], { files: withShop() });
    }
    // With the setting back, the same job is handled.
    assert.equal((await waitForValue(session, id)).observedValue, '19.99');
    await waitForQueueEmpty();
  });
}

test('[R12] when the queue cannot be reached, Create Watch fails with 500 within seconds, and works again afterwards', async () => {
  await started();
  const session = await newSession();
  const page = await setPage(html('<div id="t">19.99</div>'));
  await composeOk(['pause', 'localstack'], { files: withShop() });
  try {
    const began = Date.now();
    const response = await request('POST', '/watches', {
      body: { pageAddress: page.address, selector: '#t', alternativeSelectors: [] },
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    assert.equal(response.status, 500, response.text);
    assert.ok(Date.now() - began < 20_000, `the request took ${Date.now() - began} ms`);
  } finally {
    await composeOk(['unpause', 'localstack'], { files: withShop() });
  }
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  const { id } = await readOnce(session, html('<div id="t">after the pause</div>'));
  assert.equal((await waitForValue(session, id, 120_000)).observedValue, 'after the pause');
  await waitForQueueEmpty();
});

test('[R10] the queue exists the moment LocalStack is healthy again after a restart, and a first Check works after it', async () => {
  await started();
  await composeOk(['restart', 'localstack'], { files: withShop() });
  await waitFor('LocalStack to be healthy', async () => (await inspect('localstack')).State.Health?.Status === 'healthy', 120_000);
  assert.match(await queueUrl(), /first-check$/);
  assert.equal((await queueAttributes()).VisibilityTimeout, '120');
  const session = await newSession();
  const { id } = await readOnce(session, html('<div id="t">after the restart</div>'));
  assert.equal((await waitForValue(session, id, 120_000)).observedValue, 'after the restart');
  await waitForQueueEmpty();
});

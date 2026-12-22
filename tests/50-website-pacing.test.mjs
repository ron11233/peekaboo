// Pacing Checks to each website (ticket #23). The rule that picks the delays is unit tested; the rest
// runs on the stack of the scheduler tests, with the scheduler and both check workers stopped and the
// scheduler run on demand. The test stack turns the delays off (tests/compose.fake-shop.yaml), so that
// jobs can be read right after a run; the last test turns them back on.
//
// R1  a run sends at most 60 Watches per website; the others are not sent and keep their due time
// R2  a website that reached the cap is left out of later batches of that run, other websites still
//     proceed, and the next run sends the ones left over
// R3  plain and browser Watches of one website add up to at most 60
// R4  each website gets a random start second per run, and its k-th job this run waits
//     (start + k) mod 60 seconds: 60 jobs get 60 different seconds, one apart, wrapping at 60
// R5  SCHEDULER_SPREAD_DELAYS: unset means delays on, `off` sends every job at once, any other value is
//     refused when the scheduler starts
// R6  Create Watch stores the website: the host name, lowercase, without the port
// R7  the migration fills in the website of existing Watches with the same rule, and rolling back
//     removes the column
// R8  a Watch with no website counts as a website of its own page address
// R9  the run's log names the websites that reached the cap
//
// Contracts: server/src/scheduler/pacing.ts exports spreadDelay(start, index), randomStartSecond() and
// readSpreadDelays(env), with no runtime imports. watches.website is nullable text.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BROWSER, PLAIN, closeBrowserCheckClient, purge, takeFrom } from './browser-check-helpers.mjs';
import {
  PLAIN_POLL_LEFTOVER, closeQueueClient, createWatchOn, newSession, startFirstCheckStack, watchView, withShop,
} from './first-check-helpers.mjs';
import { cleanup, composeOk, path, sleep, sql, withSettings } from './helpers.mjs';
import {
  clearSchedulerRecord, closeSchedulerQueueClient, insertDueSeries, insertWatch, plainQueueCounts, resetState,
  runScheduler, runSchedulerOk, takeJobs, theUser, watchOfMessage,
} from './scheduler-helpers.mjs';

const SETTING = 'SCHEDULER_SPREAD_DELAYS';
const CAP = 60;

// The rule ------------------------------------------------------------------------------------------

// Node reads the TypeScript file itself, which works because it has no runtime imports.
const pacing = () => import('../server/src/scheduler/pacing.ts');

test('[R4] 60 jobs of one website get 60 different seconds from 0 to 59, one apart from the start, wrapping at 60', async () => {
  const { spreadDelay } = await pacing();
  for (const start of [0, 1, 17, 58, 59]) {
    const delays = Array.from({ length: CAP }, (unused, index) => spreadDelay(start, index));
    assert.equal(delays[0], start, `the first job does not wait the start second ${start}`);
    for (const delay of delays) assert.ok(Number.isInteger(delay) && delay >= 0 && delay <= 59, `delay ${delay} from start ${start}`);
    assert.equal(new Set(delays).size, CAP, `start ${start}: two jobs share a second`);
    for (let index = 1; index < CAP; index += 1) {
      assert.equal(delays[index], (delays[index - 1] + 1) % 60, `start ${start}: job ${index} is not one second after the one before`);
    }
  }
  assert.equal(spreadDelay(59, 1), 0, 'the second after 59 is 0');
  assert.equal(spreadDelay(30, 30), 0);
});

test('[R4] the start second of a website is a whole second from 0 to 59, and not always the same', async () => {
  const { randomStartSecond } = await pacing();
  const seen = new Set();
  for (let draw = 0; draw < 2000; draw += 1) {
    const start = randomStartSecond();
    assert.ok(Number.isInteger(start) && start >= 0 && start <= 59, `start second ${start}`);
    seen.add(start);
  }
  assert.ok(seen.size >= 30, `only ${seen.size} different start seconds in 2000 draws`);
});

test('[R5] the setting: unset means on, "off" means off, any other value is refused and named', async () => {
  const { readSpreadDelays } = await pacing();
  assert.equal(readSpreadDelays({}), true);
  assert.equal(readSpreadDelays({ [SETTING]: 'off' }), false);
  for (const value of ['', 'no', 'OFF', 'false']) {
    assert.throws(() => readSpreadDelays({ [SETTING]: value }), new RegExp(SETTING), `"${value}" was accepted`);
  }
});

// The stack -----------------------------------------------------------------------------------------

let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await startFirstCheckStack();
    await composeOk(['stop', 'scheduler', 'check-worker', 'browser-check-worker'], { files: withShop() });
    // A long poll that a stopped worker left open would still take the next job.
    await sleep(PLAIN_POLL_LEFTOVER);
  })());

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closeBrowserCheckClient();
  await cleanup();
});

// No Watches, no claimed minute and no jobs on either check queue.
async function fresh() {
  await quiet();
  await resetState();
  // Purged, not taken: a run also sends, delayed, the next executions due within its look-ahead.
  await purge(PLAIN);
  await purge(BROWSER);
}

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

// Inserts `count` due Active Watches on one website, a millisecond apart, starting `hoursAgo` whole
// hours ago, and returns their IDs oldest first. Once sent, they are next due about 15 minutes from
// now, so that a later run of the test does not find them due again. `method` is a reading method or a function of the position.
async function insertOnWebsite(website, count, { hoursAgo = 3, method = 'plain', address } = {}) {
  const methodOf = typeof method === 'function' ? method : () => method;
  const rows = Array.from({ length: count }, (unused, n) => `(${n}, ${literal(methodOf(n))})`).join(', ');
  // Each with its page-check job, paced by its website (by its address without one), and its planned
  // execution.
  return sql(`with src as (
      select gen_random_uuid() as id, n, m,
        ${address ? literal(address) : `'http://${website}/page-' || n`} as address,
        date_trunc('second', now()) - interval '${hoursAgo} hours' + n * interval '1 millisecond' as due
      from (values ${rows}) v(n, m)),
    i as (
      insert into watches (id, user_id, page_address, website, selector, alternative_selectors, status, observed_value,
        baseline, confirmed_at, reading_method)
      select id, ${literal(await theUser())}, address, ${website === null ? 'null' : literal(website)}, '#t', '{}',
        'active', 'base', 'base', now() - interval '1 day', m
      from src returning id),
    j as (
      insert into jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key)
      select 'page-check', ${literal(await theUser())}, jsonb_build_object('watchId', src.id), 15,
        case m when 'browser' then 'browser-check' else 'plain-check' end,
        ${website === null ? 'src.address' : literal(website)}
      from src join i on i.id = src.id returning id, user_id, params),
    e as (
      insert into job_executions (job_id, user_id, scheduled_at)
      select j.id, j.user_id, src.due from j join src on src.id = (j.params ->> 'watchId')::uuid
      returning job_id)
    select id from src where exists (select 1 from e) order by due`);
}

const dueTimes = async (ids) =>
  Object.fromEntries((await sql(`select id || '|' || (to_json(next_due_at) #>> '{}') from (${watchView('true')}) v
    where id = any(array[${ids.map(literal).join(', ')}]::uuid[])`)).map((row) => row.split('|')));

// The Watches of the jobs.
const idsOf = (bodies) => Promise.all(bodies.map((body) => watchOfMessage(JSON.parse(body))));

// The cap -------------------------------------------------------------------------------------------

test('[R1][R2][R5][R9] 70 due on a.test and 5 due later on b.test: a run sends 60 a.test and all 5 b.test jobs at once, and the next run sends the 10 left over', async () => {
  await fresh();
  const a = await insertOnWebsite('a.test', 70, { hoursAgo: 3 });
  const b = await insertOnWebsite('b.test', 5, { hoursAgo: 2 });
  const before = await dueTimes([...a, ...b]);

  const run = await runSchedulerOk();
  const sent = await idsOf(await takeJobs());
  assert.equal(sent.length, 65, 'the run did not send exactly 65 jobs');
  assert.equal(sent.filter((id) => a.includes(id)).length, CAP, 'a.test did not get exactly 60 jobs');
  assert.deepEqual(new Set(sent.filter((id) => b.includes(id))), new Set(b), 'b.test, due after all of a.test, did not get its 5 jobs');
  assert.deepEqual(new Set(sent.filter((id) => a.includes(id))), new Set(a.slice(0, CAP)), 'the 60 sent are not the oldest');
  // With the delays off, nothing is held back on the queue.
  assert.deepEqual(await plainQueueCounts(), { waiting: 0, inFlight: 0, delayed: 0 }, 'jobs were left on the queue');

  const later = await dueTimes([...a, ...b]);
  for (const id of a.slice(CAP)) assert.equal(later[id], before[id], 'a Watch over the cap had its due time moved');
  for (const id of [...a.slice(0, CAP), ...b]) assert.notEqual(later[id], before[id], 'a sent Watch kept its due time');

  assert.ok(run.output.includes('a.test'), `the run's log does not name a.test:\n${run.output.slice(-1500)}`);
  assert.ok(!run.output.includes('b.test'), `the run's log names b.test, which did not reach the cap:\n${run.output.slice(-1500)}`);

  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.deepEqual(new Set(await idsOf(await takeJobs())), new Set(a.slice(CAP)), 'the next run did not send the 10 left over');
});

test('[R3] plain and browser Watches of one website add up to 60 jobs in a run', async () => {
  await fresh();
  const ids = await insertOnWebsite('c.test', 70, { method: (n) => (n % 2 === 0 ? 'plain' : 'browser') });
  const before = await dueTimes(ids);
  await runSchedulerOk();
  const plain = await idsOf(await takeJobs());
  const browser = await Promise.all((await takeFrom(BROWSER)).map(watchOfMessage));
  assert.ok(plain.length > 0 && browser.length > 0, `plain ${plain.length}, browser ${browser.length}: one method got no job`);
  assert.equal(plain.length + browser.length, CAP, `plain ${plain.length} + browser ${browser.length} is not 60`);
  assert.deepEqual(new Set([...plain, ...browser]), new Set(ids.slice(0, CAP)));
  const later = await dueTimes(ids);
  for (const id of ids.slice(CAP)) assert.equal(later[id], before[id], 'a Watch over the cap had its due time moved');
});

test('[R8] Watches with no website count as a website of their page address: 62 on one page send 60, and 3 on other pages all go', async () => {
  await fresh();
  const same = await insertOnWebsite(null, 62, { address: 'http://fake-shop:8080/same-page', hoursAgo: 3 });
  // Due later than all 62, on three different pages, with no website either.
  const others = await insertDueSeries(3);
  await runSchedulerOk();
  const sent = await idsOf(await takeJobs());
  assert.equal(sent.filter((id) => same.includes(id)).length, CAP, 'the page with 62 due Watches did not get exactly 60 jobs');
  assert.deepEqual(new Set(sent.filter((id) => others.includes(id))), new Set(others), 'the other pages did not all get their job');
});

// The website column --------------------------------------------------------------------------------

test('[R6] Create Watch stores the host name in lowercase without the port', async () => {
  await quiet();
  const session = await newSession();
  const cases = [
    ['http://FAKE-Shop:8080/upper?q=1#x', 'fake-shop'],
    ['http://fake-shop/no-port', 'fake-shop'],
  ];
  for (const [address, website] of cases) {
    const id = await createWatchOn(session, address);
    const [stored, page] = (await sql(`select coalesce(website, '<null>') || '|' || page_address from watches where id = ${literal(id)}`))[0].split('|');
    assert.equal(stored, website, `the website of ${address}`);
    assert.equal(page, address, 'the page address is no longer stored as sent');
  }
});

// Reverts a migration: kept after the tests that use the column.
test('[R7] the migration fills in the website of existing Watches, and rolling back removes the column', async () => {
  await quiet();
  const typeorm = (command) => composeOk(['run', '--rm', '--no-deps', 'migrate', 'npx', 'typeorm', command, '-d',
    'dist/database/data-source.js'], { files: withShop() });
  const hasColumn = async () => (await sql(`select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'watches' and column_name = 'website'`)).length === 1;
  await resetState();
  assert.ok(await hasColumn(), 'watches has no website column');
  // Back to the schema before the column, past any migration of a later ticket.
  for (let n = 0; n < 10 && (await hasColumn()); n += 1) await typeorm('migration:revert');
  assert.ok(!(await hasColumn()), 'reverting the migrations did not remove the website column');
  const cases = {
    'http://Shop.Example:8080/p?q=1': 'shop.example',
    'https://www.A.test/x': 'www.a.test',
    'https://a.test:443/y': 'a.test',
    'http://fake-shop:8080/z': 'fake-shop',
  };
  const ids = {};
  try {
    for (const address of Object.keys(cases)) ids[address] = await insertWatch({ address });
    ids.pending = await insertWatch({ status: 'pending', address: 'http://PENDING.test/', due: null, baseline: null, observed: null });
  } finally {
    await typeorm('migration:run');
  }
  for (const [address, website] of Object.entries(cases)) {
    assert.equal((await sql(`select website from watches where id = ${literal(ids[address])}`))[0], website, address);
  }
  assert.equal((await sql(`select website from watches where id = ${literal(ids.pending)}`))[0], 'pending.test');
});

// The setting and the delays ------------------------------------------------------------------------

// The test stack turns the delays off: this file goes last, so that the setting given here wins.
const withScheduler = (settings, body) =>
  withSettings('scheduler', settings, (files) => body([...withShop(), files[1]]));

test('[R5] a run refuses an unknown value of SCHEDULER_SPREAD_DELAYS, names it and sends nothing; with the setting back the Watch is sent', async () => {
  await fresh();
  const [id] = await insertOnWebsite('e.test', 1);
  const before = await dueTimes([id]);
  const result = await withScheduler({ [SETTING]: 'sometimes' }, (files) => runScheduler(files));
  assert.notEqual(result.code, 0, 'the run succeeded');
  assert.ok(result.output.includes(SETTING), result.output.slice(-1500));
  assert.deepEqual(await idsOf(await takeJobs()), [], 'a job was sent');
  assert.deepEqual(await dueTimes([id]), before, 'the due time moved');
  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.deepEqual(await idsOf(await takeJobs()), [id]);
});

// Leaves delayed jobs on the queue: keep it last.
test('[R4][R5] with the setting unset, right after a run the 60 jobs of one website are on the queue and most of them are delayed', async () => {
  await fresh();
  await insertOnWebsite('d.test', 61);
  // compose.yaml alone leaves the setting unset, as a developer's stack does.
  await runSchedulerOk([path('compose.yaml')]);
  const counts = await plainQueueCounts();
  assert.equal(counts.waiting + counts.inFlight + counts.delayed, CAP, `the queue does not hold 60 jobs: ${JSON.stringify(counts)}`);
  // Each second of delay is used once, so only the jobs whose second has passed during the run are visible.
  assert.ok(counts.delayed >= 40, `only ${counts.delayed} of 60 jobs are delayed: ${JSON.stringify(counts)}`);
});

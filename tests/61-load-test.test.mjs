// The load test and its load shop (ticket #36), at small size. The full-size run is manual and never
// runs here. The stack is the test stack (compose.yaml and tests/compose.fake-shop.yaml, so jobs are
// sent without the pacing delays) with the load test overlay last, and CHANGE_PERCENT=5 for the shop.
//
// R1  the overlay gives the load shop the 50 host names shop-001.load-shop ... shop-050.load-shop,
//     and lists exactly those in ALLOWED_INTERNAL_HOSTS of the API, the worker and both check workers
// R2  a page of the load shop loads through two different host names, with the same content
// R3  the load shop serves /item/<n> with a #price element; with CHANGE_PERCENT=5 every 20th item
//     shows a value with the current 15-minute period number, the others a fixed value
// R4  with its defaults, the seed writes 10,000 Active Watches on 50 websites (200 each), for 500
//     load-test Users with 20 each, 10% read by browser, first due times spread over 15 minutes
// R5  each seed run first deletes the earlier load-test Users with their Watches, Checks, Changes and
//     Alerts; other Users and their Watches are untouched
// R6  the seed refuses to run without LOAD_TEST_SEED=yes, with HOST_COUNT above 50, and when the load
//     shop does not answer; in each case it writes and deletes nothing
// R7  a small seed (20 Watches, 2 hosts, all due now, 1 browser Watch) and one scheduler run record
//     20 Checks: 19 unchanged and 1 changed (the changing item), read by both methods
// R8  the changing item's Alert arrives in the fake inbox (the overlay keeps the fake email sender)
// R9  the report prints a table, then one JSON line with Checks per minute by result, Checks per
//     second, delay p50/p95/max overall and per reading method, failure reasons, still overdue, and
//     Alerts created and sent; --since sets the start of the window
// R10 the report exits non-zero when the window holds no Checks
// R11 the generator's output matches the committed overlay, and the overlay leaves
//     SCHEDULER_SPREAD_DELAYS and EMAIL_SENDER unset
//
// Contracts: `node load-test/generate-compose.mjs --print` prints the overlay without writing it. The
// seed and the report are `node dist/load-test-seed.js` and `node dist/load-test-report.js` in the API
// image. The report's last line is JSON:
//   { checks: { total, unchanged, changed, failed }, checksPerSecond,
//     perMinute: [{ minute, unchanged, changed, failed, checksPerSecond }],
//     delaySeconds: { overall, plain, browser } (each { p50, p95, max }, or null without Checks),
//     failureReasons: { <reason>: count }, stillOverdue, alerts: { created, sent } }
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  cleanEnv, cleanup, compose, composeOk, down, path, read, run, runOk, sql, waitFor, waitForHealth,
} from './helpers.mjs';
import { watchView } from './first-check-helpers.mjs';

const OVERLAY = path('load-test', 'compose.load-test.yaml');
const FILES = [path('compose.yaml'), path('tests', 'compose.fake-shop.yaml'), OVERLAY];
const ENV = { ...cleanEnv(), CHANGE_PERCENT: '5' };
const SHOP = 'http://127.0.0.1:8082';
const INBOX = 'http://127.0.0.1:8025';
const HOSTS = Array.from({ length: 50 }, (unused, n) => `shop-${String(n + 1).padStart(3, '0')}.load-shop`);
const READERS = ['api', 'worker', 'check-worker', 'browser-check-worker'];
const PERIOD_MS = 15 * 60 * 1000;

// Settings from the developer's shell must not change what the tests see.
for (const name of ['LOAD_TEST_SEED', 'WATCH_COUNT', 'HOST_COUNT', 'DUE_SPREAD_MINUTES', 'BROWSER_PERCENT', 'CHANGE_PERCENT']) {
  delete process.env[name];
}

const lt = (args, options = {}) => compose(args, { files: FILES, env: ENV, ...options });
const ltOk = (args, options = {}) => composeOk(args, { files: FILES, env: ENV, ...options });

// Runs the seed in a new container of the API image. `settings` become its environment.
const seed = (settings = {}) =>
  lt(['run', '--rm', '--no-deps', ...Object.entries(settings).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    'api', 'node', 'dist/load-test-seed.js'], { timeout: 300_000 });

const report = (...args) => lt(['run', '--rm', '--no-deps', 'api', 'node', 'dist/load-test-report.js', ...args]);

const lastJson = (stdout) => JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1));

const count = async (query) => Number((await sql(query))[0]);
const loadTestUsers = () => count(`select count(*) from users where google_subject like 'load-test-%'`);

async function shopValue(n) {
  const response = await fetch(`${SHOP}/item/${n}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, `the load shop answered ${response.status} for item ${n}`);
  const html = await response.text();
  const match = html.match(/<span id="price">([^<]*)<\/span>/);
  assert.ok(match, `item ${n} has no #price element: ${html.slice(0, 300)}`);
  return match[1];
}

const shopAnswers = async () => {
  try {
    return (await fetch(`${SHOP}/item/1`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
};

before(async () => {
  await down();
  await ltOk(['up', '--build', '-d']);
  await waitForHealth(200);
  await waitFor('the load shop to answer', shopAnswers, 60_000);
  // Checks run only when a test runs the scheduler.
  await ltOk(['stop', 'scheduler']);
});

after(cleanup);

// The overlay -------------------------------------------------------------------------------------

test('[R11] the generator prints exactly the committed overlay', async () => {
  const { stdout } = await runOk('node', [path('load-test', 'generate-compose.mjs'), '--print']);
  assert.equal(stdout, read('load-test', 'compose.load-test.yaml'));
});

test('[R1][R11] the overlay gives the load shop 50 host names, allows exactly those in the readers, and leaves pacing and email at their defaults', async () => {
  const { stdout } = await runOk('docker', ['compose', '-p', 'peekaboo-test', '-f', path('compose.yaml'), '-f', OVERLAY,
    'config', '--format', 'json'], { env: cleanEnv() });
  const { services } = JSON.parse(stdout);
  assert.ok(services['load-shop'], 'the overlay has no load-shop service');
  const aliases = Object.values(services['load-shop'].networks ?? {}).flatMap((network) => network?.aliases ?? []);
  assert.deepEqual(new Set(aliases), new Set(HOSTS), 'the load shop does not have exactly the 50 host names');
  for (const name of READERS) {
    const allowed = (services[name].environment.ALLOWED_INTERNAL_HOSTS ?? '').split(',').map((host) => host.trim());
    assert.deepEqual(new Set(allowed), new Set(HOSTS), `ALLOWED_INTERNAL_HOSTS of ${name}`);
  }
  assert.equal(services.scheduler.environment.SCHEDULER_SPREAD_DELAYS, undefined, 'the overlay turns the pacing delays off');
  assert.equal(services['alert-sender'].environment.EMAIL_SENDER, undefined, 'the overlay sets an email sender');
});

// The load shop -----------------------------------------------------------------------------------

test('[R2] a page loads through two different host names from inside the stack, with the same content', async () => {
  const script = `Promise.all(['shop-001', 'shop-050'].map((host) =>
    fetch('http://' + host + '.load-shop:8080/item/7').then(async (r) => r.status + ' ' + await r.text())))
    .then((bodies) => console.log(JSON.stringify(bodies)))`;
  const { stdout } = await ltOk(['exec', '-T', 'api', 'node', '-e', script]);
  const [first, last] = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.match(first, /^200 .*<span id="price">[^<]+<\/span>/s, `shop-001: ${first.slice(0, 200)}`);
  assert.equal(last, first, 'shop-050 served something else than shop-001');
});

test('[R3] with CHANGE_PERCENT=5 every 20th item shows the current 15-minute period, the others a fixed value', async () => {
  const periods = [Math.floor(Date.now() / PERIOD_MS)];
  const changing = [await shopValue(20), await shopValue(40)];
  const fixed = [await shopValue(19), await shopValue(21)];
  periods.push(Math.floor(Date.now() / PERIOD_MS));
  for (const value of changing) {
    assert.ok(periods.some((period) => value.includes(String(period))), `a changing item shows "${value}", not period ${periods[0]}`);
  }
  for (const value of fixed) {
    assert.ok(value.length > 0, 'a fixed item shows nothing');
    assert.ok(!periods.some((period) => value.includes(String(period))), `a fixed item shows the period: "${value}"`);
  }
  assert.notEqual(fixed[0], fixed[1], 'two items show the same price');
  assert.equal(await shopValue(19), fixed[0], 'a fixed item changed between two requests');
});

// The seed refuses --------------------------------------------------------------------------------

test('[R6] the seed refuses without LOAD_TEST_SEED=yes, with HOST_COUNT above 50, and when the load shop does not answer, and writes nothing', async () => {
  await sql(`insert into users (google_subject, email) values ('load-test-9999', 'old@load-test.invalid')`);

  const unset = await seed({ WATCH_COUNT: 20 });
  assert.notEqual(unset.code, 0, 'the seed ran without LOAD_TEST_SEED');
  assert.match(unset.output, /LOAD_TEST_SEED/);

  const tooMany = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20, HOST_COUNT: 51 });
  assert.notEqual(tooMany.code, 0, 'the seed ran with HOST_COUNT=51');
  assert.match(tooMany.output, /HOST_COUNT/);

  await ltOk(['stop', 'load-shop']);
  try {
    const noShop = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20 });
    assert.notEqual(noShop.code, 0, 'the seed ran with the load shop stopped');
    assert.match(noShop.output, /shop-001\.load-shop/, `the message does not name the address:\n${noShop.output.slice(-1500)}`);
  } finally {
    await ltOk(['start', 'load-shop']);
    await waitFor('the load shop to answer again', shopAnswers, 60_000);
  }

  assert.deepEqual(await sql(`select google_subject from users where google_subject like 'load-test-%'`), ['load-test-9999'],
    'a refused seed changed the load-test Users');
  assert.equal(await count('select count(*) from watches'), 0, 'a refused seed wrote Watches');
});

// A small run ---------------------------------------------------------------------------------------

let realWatch;
let seededAt;
let reportJson;

test('[R5][R7] a small seed writes 20 Active Watches due now for one load-test User, on 2 websites, 1 read by browser, and replaces earlier load-test Users', async () => {
  const [realUser] = await sql(`with i as (insert into users (google_subject, email) values ('real-user-36', 'real@example.com')
    returning id) select id from i`);
  [realWatch] = await sql(`with i as (insert into watches (user_id, page_address, website, selector, alternative_selectors,
    status, observed_value, baseline, confirmed_at) values ('${realUser}', 'http://fake-shop:8080/real',
    'fake-shop', '#t', '{}', 'active', 'v', 'v', now()) returning id) select id from i`);
  [seededAt] = await sql(`select now()::text`);

  const result = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20, HOST_COUNT: 2, DUE_SPREAD_MINUTES: 0, BROWSER_PERCENT: 5 });
  assert.equal(result.code, 0, `the seed failed:\n${result.output.slice(-3000)}`);

  assert.deepEqual(await sql(`select google_subject || ' ' || email from users where google_subject like 'load-test-%'`),
    ['load-test-0001 load-0001@load-test.invalid'], 'the load-test Users are not just the new one');
  // With the due time and the Failures in a row of each Watch's page-check job.
  const watches = (await sql(`select row_to_json(w) from (${watchView(
    `user_id = (select id from users where google_subject = 'load-test-0001')`)}) w`)).map((row) => JSON.parse(row));
  assert.equal(watches.length, 20);
  for (const watch of watches) {
    assert.equal(watch.status, 'active');
    assert.equal(watch.selector, '#price');
    assert.deepEqual(watch.alternative_selectors, []);
    assert.equal(watch.failure_count, 0);
    assert.ok(watch.confirmed_at, 'a Watch has no confirmation time');
    assert.equal(watch.observed_value, watch.baseline);
    const url = new URL(watch.page_address);
    assert.equal(url.hostname, watch.website);
    assert.equal(url.port, '8080');
    assert.match(url.pathname, /^\/item\/\d+$/);
  }
  const websites = Object.groupBy(watches, (watch) => watch.website);
  assert.deepEqual(Object.keys(websites).sort(), ['shop-001.load-shop', 'shop-002.load-shop']);
  assert.deepEqual(Object.values(websites).map((list) => list.length), [10, 10], 'the Watches are not spread evenly');
  assert.equal(new Set(watches.map((watch) => new URL(watch.page_address).pathname)).size, 20, 'two Watches share an item');
  assert.equal(watches.filter((watch) => watch.reading_method === 'browser').length, 1, 'not exactly 1 browser Watch');
  assert.equal(watches.filter((watch) => watch.reading_method === 'plain').length, 19);
  assert.equal(watches.filter((watch) => watch.next_due_at !== null && Date.parse(watch.next_due_at) <= Date.now() + 5000).length, 20,
    'not every Watch is due now');
  assert.equal(await count(`select count(*) from jobs j join watches w on w.id = (j.params ->> 'watchId')::uuid
    join users u on u.id = j.user_id where u.google_subject = 'load-test-0001' and j.task_id = 'page-check'
      and j.interval_minutes = 15 and j.rate_limit_key = w.website
      and j.queue = case w.reading_method when 'browser' then 'browser-check' else 'plain-check' end`),
    20, 'not every Watch has its page-check job on the queue of its method');

  // The Baseline is the shop's value, apart from the one changing item.
  let differ = 0;
  for (const watch of watches) {
    if ((await shopValue(watch.page_address.split('/').at(-1))) !== watch.baseline) differ += 1;
  }
  assert.equal(differ, 1, 'not exactly one Watch has a Baseline that differs from the shop');

  assert.equal(await count(`select count(*) from watch_creations`), 0, 'the seed wrote creation log rows');
  assert.equal(await count(`select count(*) from watches where id = '${realWatch}'`), 1, 'the real User\'s Watch was deleted');
});

test('[R7][R8] one scheduler run records 20 Checks, 1 changed, and the Alert of the changing item arrives in the fake inbox', async () => {
  await fetch(`${INBOX}/messages`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
  await sql(`update scheduler_runs set last_minute = timestamptz '2000-01-01'`);
  await ltOk(['run', '--rm', '--no-deps', 'scheduler', 'npm', 'run', 'scheduler:once'], { timeout: 120_000 });

  const loadTestChecks = `select c.result, w.reading_method from checks c join watches w on w.id = c.watch_id
    join users u on u.id = w.user_id where u.google_subject like 'load-test-%'`;
  await waitFor('20 Checks', async () => (await sql(loadTestChecks)).length >= 20, 150_000);
  const checks = (await sql(loadTestChecks)).map((row) => row.split('|'));
  assert.equal(checks.length, 20);
  assert.equal(checks.filter(([result]) => result === 'changed').length, 1, `results: ${checks.map(([r]) => r)}`);
  assert.equal(checks.filter(([result]) => result === 'unchanged').length, 19);
  assert.ok(checks.some(([result, method]) => method === 'browser' && result !== 'failed'), 'the browser Watch was not read');

  const [email, newValue] = (await sql(`select u.email || '|' || c.new_value from changes c join watches w on w.id = c.watch_id
    join users u on u.id = w.user_id`))[0].split('|');
  assert.equal(email, 'load-0001@load-test.invalid');
  const message = await waitFor('the Alert in the fake inbox', async () => {
    const list = await (await fetch(`${INBOX}/messages`, { signal: AbortSignal.timeout(5000) })).json();
    return list.find((item) => item.to === email);
  }, 60_000);
  assert.ok(message.text.includes(newValue), 'the email does not show the new value');
  await waitFor('the Alert to be marked sent', async () => (await count('select count(*) from alerts where sent_at is not null')) === 1, 30_000);
});

test('[R9] the report shows the Checks by result and minute, the rate, the delays per method, still overdue and the Alerts', async () => {
  const result = await report();
  assert.equal(result.code, 0, `the report failed:\n${result.output.slice(-3000)}`);
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  assert.ok(lines.length > 1, 'the report prints no table before its JSON line');
  reportJson = lastJson(result.stdout);
  assert.deepEqual(reportJson.checks, { total: 20, unchanged: 19, changed: 1, failed: 0 });
  assert.ok(reportJson.checksPerSecond > 0, `checksPerSecond ${reportJson.checksPerSecond}`);
  assert.ok(Array.isArray(reportJson.perMinute) && reportJson.perMinute.length > 0, 'no Checks per minute');
  const sum = (key) => reportJson.perMinute.reduce((total, minute) => total + minute[key], 0);
  assert.deepEqual([sum('unchanged'), sum('changed'), sum('failed')], [19, 1, 0], 'the minutes do not add up');
  for (const minute of reportJson.perMinute) {
    assert.ok(!Number.isNaN(Date.parse(minute.minute)), `not a time: ${minute.minute}`);
    assert.equal(typeof minute.checksPerSecond, 'number');
  }
  for (const method of ['overall', 'plain', 'browser']) {
    const delay = reportJson.delaySeconds[method];
    assert.ok(delay, `no delay for ${method}`);
    for (const key of ['p50', 'p95', 'max']) {
      assert.ok(typeof delay[key] === 'number' && delay[key] >= 0, `${method} ${key}: ${delay[key]}`);
    }
    assert.ok(delay.p50 <= delay.p95 && delay.p95 <= delay.max, `${method}: ${JSON.stringify(delay)}`);
  }
  // The changed Check waited for its second look, 10 seconds after the first.
  assert.ok(reportJson.delaySeconds.overall.max >= 10, `max delay ${reportJson.delaySeconds.overall.max}`);
  assert.deepEqual(reportJson.failureReasons, {});
  assert.equal(reportJson.stillOverdue, 0);
  assert.deepEqual(reportJson.alerts, { created: 1, sent: 1 });
});

test('[R9][R10] --since sets the window: from before the seed it holds the 20 Checks, from now on none, and the report exits non-zero', async () => {
  const from = await report('--since', seededAt);
  assert.equal(from.code, 0, from.output.slice(-2000));
  assert.equal(lastJson(from.stdout).checks.total, 20);

  const [now] = await sql(`select now()::text`);
  const empty = await report('--since', now);
  assert.notEqual(empty.code, 0, 'the report succeeded with no Checks in the window');
  assert.match(empty.output, /no Checks in the window/i);
});

// Full size -----------------------------------------------------------------------------------------

test('[R4][R5][R10] with its defaults the seed replaces the small run with 10,000 Watches on 50 websites for 500 Users, and the new window holds no Checks', async () => {
  const result = await seed({ LOAD_TEST_SEED: 'yes' });
  assert.equal(result.code, 0, `the seed failed:\n${result.output.slice(-3000)}`);

  const ofLoadTest = `from watches w join users u on u.id = w.user_id where u.google_subject like 'load-test-%'`;
  assert.equal(await loadTestUsers(), 500);
  assert.equal(await count(`select count(*) from (select u.id from users u join watches w on w.user_id = u.id
    where u.google_subject like 'load-test-%' group by u.id having count(*) = 20) t`), 500, 'not every User has 20 Watches');
  assert.equal(await count(`select count(*) ${ofLoadTest} and w.status = 'active'`), 10_000);
  const perWebsite = await sql(`select w.website || '|' || count(*) ${ofLoadTest} group by w.website order by w.website`);
  assert.deepEqual(perWebsite, HOSTS.map((host) => `${host}|200`));
  assert.equal(await count(`select count(*) ${ofLoadTest} and w.reading_method = 'browser'`), 1000);
  assert.equal(await count(`select count(distinct w.page_address) ${ofLoadTest}`), 10_000);
  const [spread] = await sql(`select extract(epoch from max(e.scheduled_at) - min(e.scheduled_at)) || '|'
    || extract(epoch from now() - min(e.scheduled_at))
    from job_executions e join users u on u.id = e.user_id where u.google_subject like 'load-test-%'`);
  const [seconds, sinceFirst] = spread.split('|').map(Number);
  assert.ok(seconds > 14 * 60 && seconds <= 15 * 60, `the first due times are spread over ${seconds} s`);
  assert.ok(sinceFirst >= 0 && sinceFirst < 120, `the first due time is ${sinceFirst} s before now`);

  // The small run is gone with its history; the real User's Watch is not.
  assert.equal(await count(`select count(*) from users where google_subject in ('load-test-9999')`), 0);
  assert.equal(await count('select count(*) from checks'), 0, 'Checks of the small run are left');
  assert.equal(await count('select count(*) from changes'), 0);
  assert.equal(await count('select count(*) from alerts'), 0);
  assert.equal(await count(`select count(*) from watches where id = '${realWatch}'`), 1, 'the real User\'s Watch was deleted');
  assert.equal(await count(`select count(*) from users where google_subject = 'real-user-36'`), 1);

  const empty = await report();
  assert.notEqual(empty.code, 0, 'the report succeeded with no Checks since the new seed');
  assert.match(empty.output, /no Checks in the window/i);
});

// Ticket #37: the seed and the report on AWS -------------------------------------------------------
//
// #37 R5 the seed's LOAD_SHOP_DOMAIN (default load-shop) names the hosts shop-<kkk>.<domain>, also in
//        its check that the load shop answers; LOAD_TEST_EMAIL (default load-{n}@load-test.invalid)
//        gives each User's email, {n} being its 4-digit number. A bad value of either is refused and
//        nothing is written. The defaults are checked by the tests above.
// #37 R6 the report's --judge-from <time> judges the Checks saved from that time to now: Checks per
//        second at least 10.5, p95 delay at most 90 s, and at most 1% of the load-test Watches still
//        overdue. It prints `Database verdict: PASS` (or FAIL), and its JSON has
//        judgement: { from, checks, checksPerSecond, p95DelaySeconds, overduePercent, rateOk, delayOk,
//        overdueOk, pass, thresholds: { minChecksPerSecond, maxP95DelaySeconds, maxOverduePercent } },
//        or null without the option. A bad time is refused.

const DOMAIN_OVERLAY = path('tests', 'compose.load-shop-domain.yaml');
const ofLoadTestWatches = `from watches w join users u on u.id = w.user_id where u.google_subject like 'load-test-%'`;

async function loadShopIp() {
  const { stdout } = await ltOk(['ps', '-q', 'load-shop']);
  const { stdout: ip } = await runOk('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', stdout.trim()]);
  assert.match(ip.trim(), /^\d+\.\d+\.\d+\.\d+$/, `the load shop's address: ${ip}`);
  return ip.trim();
}

const snapshot = async () => [await loadTestUsers(), await count(`select count(*) from watches`)];

test('[#37 R5] the seed refuses a bad LOAD_SHOP_DOMAIN or LOAD_TEST_EMAIL, and a domain where the shop does not answer, naming it, and writes nothing', async () => {
  const before = await snapshot();

  const badDomain = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20, LOAD_SHOP_DOMAIN: 'bad_domain..test' });
  assert.notEqual(badDomain.code, 0, 'the seed ran with a bad LOAD_SHOP_DOMAIN');
  assert.match(badDomain.output, /LOAD_SHOP_DOMAIN/);

  const badEmail = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20, LOAD_TEST_EMAIL: 'everyone@example.test' });
  assert.notEqual(badEmail.code, 0, 'the seed ran with a LOAD_TEST_EMAIL without {n}');
  assert.match(badEmail.output, /LOAD_TEST_EMAIL/);

  const nowhere = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 20, LOAD_SHOP_DOMAIN: 'nowhere.test' });
  assert.notEqual(nowhere.code, 0, 'the seed ran with a domain where the load shop does not answer');
  assert.match(nowhere.output, /shop-001\.nowhere\.test/, `the message does not name the address:\n${nowhere.output.slice(-1500)}`);

  assert.deepEqual(await snapshot(), before, 'a refused seed changed the Users or Watches');
});

test('[#37 R5] with LOAD_SHOP_DOMAIN and LOAD_TEST_EMAIL the seed writes the Watches on shop-<kkk>.<domain> and the Users with that email', async () => {
  const result = await compose(
    ['run', '--rm', '--no-deps', '-e', 'LOAD_TEST_SEED=yes', '-e', 'WATCH_COUNT=40', '-e', 'HOST_COUNT=2', '-e', 'DUE_SPREAD_MINUTES=0',
      '-e', 'LOAD_SHOP_DOMAIN=shop.test', '-e', 'LOAD_TEST_EMAIL=success+{n}@simulator.amazonses.com', 'api', 'node', 'dist/load-test-seed.js'],
    { files: [...FILES, DOMAIN_OVERLAY], env: { ...ENV, LOAD_SHOP_IP: await loadShopIp() }, timeout: 300_000 },
  );
  assert.equal(result.code, 0, `the seed failed:\n${result.output.slice(-3000)}`);

  assert.deepEqual(await sql(`select google_subject || ' ' || email from users where google_subject like 'load-test-%' order by 1`),
    ['load-test-0001 success+0001@simulator.amazonses.com', 'load-test-0002 success+0002@simulator.amazonses.com']);
  assert.deepEqual(await sql(`select w.website || '|' || count(*) ${ofLoadTestWatches} group by w.website order by w.website`),
    ['shop-001.shop.test|20', 'shop-002.shop.test|20']);
  const addresses = await sql(`select w.page_address ${ofLoadTestWatches} order by w.page_address`);
  assert.equal(addresses.length, 40);
  for (const address of addresses) {
    assert.match(address, /^http:\/\/shop-00[12]\.shop\.test:8080\/item\/\d+$/);
  }
  assert.ok(addresses.includes('http://shop-001.shop.test:8080/item/1'), 'item 1 is not on shop-001');
});

// Replaces the Checks of the load-test Watches: `checks` saved over the last 4 seconds with the given
// delay, plus as many 5 minutes ago with a delay of 500 s, and makes `overdue` Watches overdue.
// Returns the time 10 seconds ago, from which to judge.
async function judgedRun({ checks, delay, overdue }) {
  await sql(`delete from checks c using watches w, users u where c.watch_id = w.id and w.user_id = u.id
    and u.google_subject like 'load-test-%'`);
  // The planned executions of their page-check jobs.
  const planned = `job_executions e join users u on u.id = e.user_id
    where u.google_subject like 'load-test-%' and e.status in ('pending', 'retrying')`;
  await sql(`update job_executions set scheduled_at = now() + interval '15 minutes'
    where id in (select e.id from ${planned})`);
  if (overdue > 0) {
    await sql(`update job_executions set scheduled_at = now() - interval '5 minutes'
      where id in (select e.id from ${planned} order by e.id limit ${overdue})`);
  }
  const insert = (ago, seconds, limit) => sql(`insert into checks (watch_id, due_at, result, value, created_at)
    select w.id, now() - ${ago} - k * interval '400 ms' - interval '${seconds} seconds', 'unchanged', 'v', now() - ${ago} - k * interval '400 ms'
    from (select w.id ${ofLoadTestWatches}) w cross join generate_series(0, 9) k limit ${limit}`);
  await insert(`interval '5 minutes'`, 500, 1000);
  await insert(`interval '0 seconds'`, delay, checks);
  const [from] = await sql(`select to_json(now() - interval '10 seconds') #>> '{}'`);
  return from;
}

const since = async () => (await sql(`select to_json(now() - interval '10 minutes') #>> '{}'`))[0];

test('[#37 R6] --judge-from judges only the Checks from that time: PASS at 1000 Checks in about 10 s, a 30 s delay and 1% overdue', async () => {
  const result = await seed({ LOAD_TEST_SEED: 'yes', WATCH_COUNT: 100, HOST_COUNT: 2, DUE_SPREAD_MINUTES: 0 });
  assert.equal(result.code, 0, `the seed failed:\n${result.output.slice(-3000)}`);

  const from = await judgedRun({ checks: 1000, delay: 30, overdue: 1 });
  const judged = await report('--since', await since(), '--judge-from', from);
  assert.equal(judged.code, 0, judged.output.slice(-3000));
  const json = lastJson(judged.stdout);
  // The window holds the earlier Checks too; the judged part does not.
  assert.equal(json.checks.total, 2000);
  assert.equal(json.judgement.checks, 1000);
  assert.equal(Date.parse(json.judgement.from), Date.parse(from));
  assert.ok(json.judgement.checksPerSecond >= 10.5, `checksPerSecond ${json.judgement.checksPerSecond}`);
  assert.ok(Math.abs(json.judgement.p95DelaySeconds - 30) < 1, `p95 ${json.judgement.p95DelaySeconds}`);
  assert.equal(json.judgement.overduePercent, 1);
  assert.deepEqual(
    [json.judgement.rateOk, json.judgement.delayOk, json.judgement.overdueOk, json.judgement.pass],
    [true, true, true, true],
  );
  assert.deepEqual(json.judgement.thresholds, { minChecksPerSecond: 10.5, maxP95DelaySeconds: 90, maxOverduePercent: 1 });
  assert.match(judged.stdout, /^Database verdict: PASS$/m);

  const plain = await report('--since', await since());
  assert.equal(plain.code, 0, plain.output.slice(-3000));
  assert.equal(lastJson(plain.stdout).judgement, null, 'a report without --judge-from judges');
  assert.doesNotMatch(plain.stdout, /verdict/i);
});

for (const [name, run, failed] of [
  ['too few Checks per second', { checks: 50, delay: 30, overdue: 0 }, 'rateOk'],
  ['a p95 delay over 90 s', { checks: 1000, delay: 120, overdue: 0 }, 'delayOk'],
  ['over 1% still overdue', { checks: 1000, delay: 30, overdue: 2 }, 'overdueOk'],
]) {
  test(`[#37 R6] --judge-from says FAIL with ${name}`, async () => {
    const from = await judgedRun(run);
    const judged = await report('--since', await since(), '--judge-from', from);
    assert.equal(judged.code, 0, judged.output.slice(-3000));
    const { judgement } = lastJson(judged.stdout);
    for (const key of ['rateOk', 'delayOk', 'overdueOk']) {
      assert.equal(judgement[key], key !== failed, `${key}: ${JSON.stringify(judgement)}`);
    }
    assert.equal(judgement.pass, false);
    assert.match(judged.stdout, /^Database verdict: FAIL$/m);
  });
}

test('[#37 R6] the report refuses a --judge-from that is not a time', async () => {
  const bad = await report('--judge-from', 'not-a-time');
  assert.notEqual(bad.code, 0, 'the report ran with a bad --judge-from');
  assert.match(bad.output, /--judge-from[^\n]*\btime\b/i, bad.output.slice(-1500));
});

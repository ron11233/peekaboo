// Deleting expired Pending Watches and old Checks (ticket #24). Same stack as the scheduler tests,
// with the scheduler service stopped and the scheduler run on demand. Rows are made with SQL and given
// old creation times; Watches are read through the API, Checks with SQL since the API does not show them.
//
// R1  a run deletes Pending Watches created more than 24 hours ago (gone from List and Get); younger
//     ones stay
// R2  a User at 20 Watches, one of them an expired Pending Watch, can create a Watch after a run
// R3  a run deletes Checks saved more than 7 days ago; younger ones stay
// R4  both are deleted in batches of at most 1,000 rows, each in its own transaction, at most 20
//     batches per kind per run: 2,500 old Checks go in one run, 20,500 take two runs
// R5  the run's log gives the number of each kind deleted
// R6  Active and Broken Watches created 30 days ago stay, with their Changes and Alerts
// R7  only the run that claimed the minute deletes: of two runs in one minute one deletes, both
//     succeed; a run in a minute already claimed deletes nothing
// R8  a migration adds an index on checks(created_at) and one on watches(created_at) for Pending
//     Watches; rolling it back removes both
// R9  when one kind fails, the error is logged, the other kind is still deleted and the run succeeds
// R10 an expired Pending Watch locked by another transaction is skipped without waiting; the others go
// R11 deleting an expired Pending Watch removes its Checks and keeps its row in watch_creations
// R12 a Check's age is its saved time (created_at), not its due time
//
// Contract: the run's log contains "<n> expired Pending Watch" and "<n> old Check".
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { account, assertStatus, request, signIn } from './auth-helpers.mjs';
import { closeQueueClient, html, setPage, startFirstCheckStack, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, sql } from './helpers.mjs';
import {
  clearSchedulerRecord, closeSchedulerQueueClient, lockWatch, resetState, runScheduler, runSchedulerOk,
  withinOneMinute,
} from './scheduler-helpers.mjs';

let quietStack;
const quiet = () =>
  (quietStack ??= (async () => {
    await startFirstCheckStack();
    // Only the tests run the scheduler, so that nothing is deleted behind their back.
    await composeOk(['stop', 'scheduler'], { files: withShop() });
  })());

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  await cleanup();
});

// No Watches (and so no Checks) and no claimed minute.
async function fresh() {
  await quiet();
  await resetState();
}

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });
const count = async (query) => Number((await sql(query))[0]);
const exists = async (table, id) => (await count(`select count(*) from ${table} where id = ${literal(id)}`)) === 1;

// A Watch of `userId` created `age` ago (an SQL interval). Active and Broken ones are not due, so that
// a run sends nothing.
async function insertWatch(userId, status, age) {
  const fields = {
    pending: `'pending', null, null, null, null`,
    active: `'active', 'base', 'base', now() - interval '1 day', null`,
    broken: `'broken', null, 'base', now() - interval '1 day', 'page_gone'`,
  }[status];
  const [id] = await sql(`with i as (
    insert into watches (user_id, page_address, website, selector, alternative_selectors, status, observed_value,
      baseline, confirmed_at, failure_reason, created_at)
    values (${literal(userId)}, 'http://fake-shop:8080/cleanup', 'fake-shop', '#t', '{}', ${fields},
      now() - interval ${literal(age)})
    returning id) select id from i`);
  return id;
}

// `n` Checks of a Watch saved `age` ago, with due times a second apart before `dueAge` ago. Returns
// the ID of the first one.
async function insertChecks(watchId, age, { n = 1, dueAge = age } = {}) {
  const [id] = await sql(`with i as (
    insert into checks (watch_id, due_at, result, value, created_at)
    select ${literal(watchId)}, now() - interval ${literal(dueAge)} - s * interval '1 second', 'unchanged', 'base',
      now() - interval ${literal(age)}
    from generate_series(1, ${n}) s returning id)
    select id from i limit 1`);
  return id;
}

// A Change and its Alert, both made `age` ago and the Alert already sent.
async function insertChange(watchId, age) {
  const [change] = await sql(`with i as (
    insert into changes (watch_id, old_value, new_value, created_at)
    values (${literal(watchId)}, 'old', 'new', now() - interval ${literal(age)}) returning id) select id from i`);
  const [alert] = await sql(`with i as (
    insert into alerts (watch_id, type, change_id, created_at, sent_at)
    values (${literal(watchId)}, 'change', ${literal(change)}, now() - interval ${literal(age)}, now() - interval ${literal(age)})
    returning id) select id from i`);
  return { change, alert };
}

async function insertBrokenAlert(watchId, age) {
  const [alert] = await sql(`with i as (
    insert into alerts (watch_id, type, created_at, sent_at)
    values (${literal(watchId)}, 'broken', now() - interval ${literal(age)}, now() - interval ${literal(age)})
    returning id) select id from i`);
  return alert;
}

// The number given in the run's log for each kind, or undefined.
function deletedCounts(output) {
  const number = (pattern) => {
    const match = output.match(pattern);
    return match ? Number(match[1]) : undefined;
  };
  return { pending: number(/(\d+) expired Pending Watch/), checks: number(/(\d+) old Check/) };
}

const checkCount = (watchId) => count(`select count(*) from checks where watch_id = ${literal(watchId)}`);
const tail = (output) => output.slice(-2000);

// Pending Watches --------------------------------------------------------------------------------

test('[R1][R11] a Pending Watch created 24 h 1 min ago is gone from List and Get, with its Checks; one created 23 h 59 min ago stays; the creation log row is kept', async () => {
  await fresh();
  const session = await signIn();
  const expired = await insertWatch(session.userId, 'pending', '24 hours 1 minute');
  const young = await insertWatch(session.userId, 'pending', '23 hours 59 minutes');
  await insertChecks(expired, '1 hour');
  await sql(`insert into watch_creations (user_id, watch_id, created_at)
    values (${literal(session.userId)}, ${literal(expired)}, now() - interval '24 hours 1 minute')`);

  const listBefore = await request('GET', '/watches', { headers: bearer(session) });
  assertStatus(listBefore, 200, 'list before the run');
  assert.deepEqual(new Set(listBefore.body.map((watch) => watch.id)), new Set([expired, young]), 'the setup is not listed');

  await runSchedulerOk();

  const list = await request('GET', '/watches', { headers: bearer(session) });
  assertStatus(list, 200, 'list after the run');
  assert.deepEqual(list.body.map((watch) => watch.id), [young], 'List does not show only the young Pending Watch');
  assertStatus(await request('GET', `/watches/${expired}`, { headers: bearer(session) }), 404, 'Get of the expired Watch');
  assertStatus(await request('GET', `/watches/${young}`, { headers: bearer(session) }), 200, 'Get of the young Watch');
  assert.equal(await checkCount(expired), 0, 'the Checks of the expired Watch are left');
  assert.equal(await count(`select count(*) from watch_creations where watch_id = ${literal(expired)}`), 1,
    'the creation log row of the expired Watch was deleted');
});

test('[R2] a User at 20 Watches, one of them an expired Pending Watch, is refused before a run and can create a Watch after it', async () => {
  await fresh();
  const page = await setPage(html('<div id="t">19.99</div>'));
  const session = await signIn(account());
  await sql(`insert into watches (user_id, page_address, selector, alternative_selectors, status, observed_value,
      baseline, confirmed_at)
    select ${literal(session.userId)}, 'http://fake-shop:8080/seed', '#t', '{}', 'active', 'base', 'base', now()
    from generate_series(1, 19)`);
  await insertWatch(session.userId, 'pending', '2 days');
  const create = () => request('POST', '/watches', {
    body: { pageAddress: page.address, selector: '#t', alternativeSelectors: [] }, headers: bearer(session),
  });

  const refused = await create();
  assertStatus(refused, 429, 'create before the run');
  assert.equal(refused.body?.reason, 'watch_limit_reached', refused.text);

  await runSchedulerOk();
  assertStatus(await create(), 201, 'create after the run');
});

// Checks -----------------------------------------------------------------------------------------

test('[R3][R6][R12] Checks saved 7 days 1 min ago are deleted and those saved 6 days 23 h ago stay; Active and Broken Watches 30 days old stay with their Changes and Alerts', async () => {
  await fresh();
  const session = await signIn();
  const active = await insertWatch(session.userId, 'active', '30 days');
  const broken = await insertWatch(session.userId, 'broken', '30 days');
  const old = await insertChecks(active, '7 days 1 minute');
  const oldOfBroken = await insertChecks(broken, '7 days 1 minute', { dueAge: '7 days 2 minutes' });
  const young = await insertChecks(active, '6 days 23 hours');
  // Due long ago but saved recently: its age is the saved time.
  const lateSaved = await insertChecks(active, '1 hour', { dueAge: '10 days' });
  const activeChange = await insertChange(active, '30 days');
  const brokenChange = await insertChange(broken, '30 days');
  const brokenAlert = await insertBrokenAlert(broken, '30 days');

  await runSchedulerOk();

  assert.ok(!(await exists('checks', old)), 'the old Check of the Active Watch is left');
  assert.ok(!(await exists('checks', oldOfBroken)), 'the old Check of the Broken Watch is left');
  assert.ok(await exists('checks', young), 'the Check saved 6 days 23 hours ago was deleted');
  assert.ok(await exists('checks', lateSaved), 'a Check saved an hour ago but due 10 days ago was deleted');
  for (const id of [active, broken]) {
    const response = await request('GET', `/watches/${id}`, { headers: bearer(session) });
    assertStatus(response, 200, `Get of the 30-day-old Watch ${id}`);
  }
  assert.deepEqual((await sql(`select status from watches where id in (${literal(active)}, ${literal(broken)}) order by status`)),
    ['active', 'broken'], 'the statuses changed');
  for (const { change, alert } of [activeChange, brokenChange]) {
    assert.ok(await exists('changes', change), 'a 30-day-old Change was deleted');
    assert.ok(await exists('alerts', alert), 'a 30-day-old Change Alert was deleted');
  }
  assert.ok(await exists('alerts', brokenAlert), 'a 30-day-old Broken Alert was deleted');
});

test('[R4][R5] 2,500 old Checks and an expired Pending Watch go in one run, in transactions of at most 1,000 Checks, and the log gives both counts', async () => {
  await fresh();
  const session = await signIn();
  const watch = await insertWatch(session.userId, 'active', '30 days');
  await insertChecks(watch, '8 days', { n: 2500 });
  const young = await insertChecks(watch, '1 day');
  await insertWatch(session.userId, 'pending', '25 hours');
  // Records, for each delete statement on checks, its transaction and how many rows it removed.
  await sql(`create table cleanup_test_log (tx bigint, n int);
    create function cleanup_test_log() returns trigger language plpgsql as $$
    begin insert into cleanup_test_log select txid_current(), count(*) from removed; return null; end $$;
    create trigger cleanup_test_log after delete on checks referencing old table as removed
    for each statement execute function cleanup_test_log()`);
  let run;
  let perTransaction;
  try {
    run = await runSchedulerOk();
    perTransaction = (await sql('select sum(n) from cleanup_test_log group by tx having sum(n) > 0')).map(Number);
  } finally {
    await sql('drop trigger cleanup_test_log on checks; drop function cleanup_test_log(); drop table cleanup_test_log');
  }
  assert.equal(await checkCount(watch), 1, 'the old Checks were not all deleted, or the young one was');
  assert.ok(await exists('checks', young), 'the young Check was deleted');
  assert.equal(perTransaction.reduce((sum, n) => sum + n, 0), 2500, `deleted per transaction: ${perTransaction}`);
  assert.ok(perTransaction.length >= 3, `2,500 Checks were deleted in ${perTransaction.length} transaction(s)`);
  assert.ok(perTransaction.every((n) => n <= 1000), `a transaction deleted more than 1,000 Checks: ${perTransaction}`);
  assert.deepEqual(deletedCounts(run.output), { pending: 1, checks: 2500 }, `the log does not give the counts:\n${tail(run.output)}`);
});

test('[R4][R5] 20,500 old Checks take two runs: the first deletes 20,000, the next the other 500', async () => {
  await fresh();
  const session = await signIn();
  const watch = await insertWatch(session.userId, 'active', '30 days');
  await insertChecks(watch, '8 days', { n: 20500 });

  const first = await runSchedulerOk();
  assert.equal(await checkCount(watch), 500, 'the first run did not stop after 20 batches of 1,000');
  assert.equal(deletedCounts(first.output).checks, 20000, tail(first.output));

  await clearSchedulerRecord();
  const second = await runSchedulerOk();
  assert.equal(await checkCount(watch), 0, 'the next run did not delete the rest');
  assert.equal(deletedCounts(second.output).checks, 500, tail(second.output));
});

// The minute -------------------------------------------------------------------------------------

test('[R7] of two runs in one minute only one deletes and both succeed; a run in a minute already claimed deletes nothing', async () => {
  await quiet();
  const session = await signIn();
  const facts = await withinOneMinute(async () => {
    await resetState();
    const pending = await insertWatch(session.userId, 'pending', '2 days');
    const active = await insertWatch(session.userId, 'active', '30 days');
    const check = await insertChecks(active, '8 days');
    const runs = await Promise.all([runScheduler(), runScheduler()]);
    const afterBoth = { pending: await exists('watches', pending), check: await exists('checks', check) };
    return { runs, afterBoth };
  });
  for (const [index, run] of facts.runs.entries()) assert.equal(run.code, 0, `run ${index} failed:\n${tail(run.output)}`);
  const counted = facts.runs.map((run) => deletedCounts(run.output));
  assert.equal(counted.filter((counts) => counts.pending === 1 && counts.checks === 1).length, 1,
    `not exactly one run reported the deletes: ${JSON.stringify(counted)}`);
  assert.equal(counted.filter((counts) => counts.pending > 0 || counts.checks > 0).length, 1, 'both runs deleted');
  assert.deepEqual(facts.afterBoth, { pending: false, check: false }, 'the two runs left expired rows');


  const claimed = await withinOneMinute(async () => {
    await resetState();
    const pending = await insertWatch(session.userId, 'pending', '2 days');
    const active = await insertWatch(session.userId, 'active', '30 days');
    const check = await insertChecks(active, '8 days');
    await sql(`update scheduler_runs set last_minute = date_trunc('minute', now())`);
    const run = await runScheduler();
    return { run, pending, check, left: { pending: await exists('watches', pending), check: await exists('checks', check) } };
  });
  assert.equal(claimed.run.code, 0, tail(claimed.run.output));
  assert.deepEqual(claimed.left, { pending: true, check: true }, 'a run in a claimed minute deleted');

  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.ok(!(await exists('watches', claimed.pending)), 'the run after clearing the record did not delete the Pending Watch');
  assert.ok(!(await exists('checks', claimed.check)), 'the run after clearing the record did not delete the Check');
});

// Locks and errors -------------------------------------------------------------------------------

test('[R10] an expired Pending Watch locked by another transaction is skipped without waiting, and another expired one is deleted', async () => {
  await fresh();
  const session = await signIn();
  const locked = await insertWatch(session.userId, 'pending', '2 days');
  const free = await insertWatch(session.userId, 'pending', '2 days');
  const { finished } = await lockWatch(locked, 30);
  const run = await runScheduler();
  const stillLocked = await count(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and pid <> pg_backend_pid()`);
  await finished;
  assert.equal(run.code, 0, tail(run.output));
  assert.equal(stillLocked, 1, 'the run waited for the lock to end');
  assert.ok(!(await exists('watches', free)), 'the free expired Watch is left');
  assert.ok(await exists('watches', locked), 'the locked Watch was deleted');
});

test('[R9] when deleting Pending Watches fails, the error is logged, old Checks are still deleted and the run succeeds', async () => {
  await fresh();
  const session = await signIn();
  const pending = await insertWatch(session.userId, 'pending', '2 days');
  const active = await insertWatch(session.userId, 'active', '30 days');
  const check = await insertChecks(active, '8 days');
  await sql(`create function cleanup_test_refuse() returns trigger language plpgsql as $$
    begin raise exception 'cleanup-test-refusal'; end $$;
    create trigger cleanup_test_refuse before delete on watches for each row
    when (old.status = 'pending') execute function cleanup_test_refuse()`);
  let run;
  try {
    run = await runScheduler();
  } finally {
    await sql('drop trigger cleanup_test_refuse on watches; drop function cleanup_test_refuse()');
  }
  assert.equal(run.code, 0, `the run failed:\n${tail(run.output)}`);
  assert.ok(run.output.includes('cleanup-test-refusal'), `the error is not logged:\n${tail(run.output)}`);
  assert.ok(await exists('watches', pending), 'the Pending Watch is gone although its delete was refused');
  assert.ok(!(await exists('checks', check)), 'the old Check was not deleted');
});

// Added after the freeze (CI round 2). When the database plans a delete as a nested loop that runs
// the batch query again for each row, a query that skips locked rows also skips the rows that the
// delete itself has just removed, and takes the next ones: one statement then deleted every old row.
// The planner settings below force that plan for the scheduler's connections.
test('[R4] each transaction deletes at most 1,000 rows of each kind even when the database plans the delete as a nested loop', async () => {
  await fresh();
  const session = await signIn();
  const watch = await insertWatch(session.userId, 'active', '30 days');
  await insertChecks(watch, '8 days', { n: 2500 });
  await sql(`insert into watches (user_id, page_address, website, selector, alternative_selectors, status, created_at)
    select ${literal(session.userId)}, 'http://fake-shop:8080/cleanup', 'fake-shop', '#t', '{}', 'pending',
      now() - interval '2 days' from generate_series(1, 1500)`);
  const planner = ['enable_hashjoin', 'enable_mergejoin', 'enable_hashagg', 'enable_sort', 'enable_material'];
  await sql(`create table cleanup_test_log (tbl text, tx bigint, n int);
    create function cleanup_test_log() returns trigger language plpgsql as $$
    begin insert into cleanup_test_log select TG_TABLE_NAME, txid_current(), count(*) from removed; return null; end $$;
    create trigger cleanup_test_log after delete on checks referencing old table as removed
    for each statement execute function cleanup_test_log();
    create trigger cleanup_test_log after delete on watches referencing old table as removed
    for each statement execute function cleanup_test_log()`);
  let run;
  let perTransaction;
  try {
    for (const setting of planner) await sql(`do $$ begin execute format('alter database %I set ${setting} = off', current_database()); end $$`);
    run = await runScheduler();
    perTransaction = (await sql(`select tbl || '|' || sum(n) from cleanup_test_log group by tbl, tx having sum(n) > 0`))
      .map((row) => row.split('|')).map(([table, n]) => ({ table, n: Number(n) }));
  } finally {
    for (const setting of planner) await sql(`do $$ begin execute format('alter database %I reset ${setting}', current_database()); end $$`);
    await sql(`drop trigger cleanup_test_log on checks; drop trigger cleanup_test_log on watches;
      drop function cleanup_test_log(); drop table cleanup_test_log`);
  }
  assert.equal(run.code, 0, tail(run.output));
  for (const table of ['checks', 'watches']) {
    const sizes = perTransaction.filter((entry) => entry.table === table).map((entry) => entry.n);
    assert.ok(sizes.length > 0, `nothing was deleted from ${table}`);
    assert.ok(sizes.every((n) => n <= 1000), `a transaction deleted more than 1,000 rows of ${table}: ${sizes}`);
  }
  assert.deepEqual(deletedCounts(run.output), { pending: 1500, checks: 2500 }, tail(run.output));
  assert.equal(await checkCount(watch), 0, 'old Checks are left');
});

// The migration ----------------------------------------------------------------------------------

// Reverts migrations: kept last.
test('[R8] the migration adds an index on checks(created_at) and one on watches(created_at) for Pending Watches; rolling back removes both', async () => {
  await fresh();
  const typeorm = (command) => composeOk(['run', '--rm', '--no-deps', 'migrate', 'npx', 'typeorm', command, '-d',
    'dist/database/data-source.js'], { files: withShop() });
  const indexes = async () => {
    const definitions = await sql(`select indexdef from pg_indexes where schemaname = 'public'
      and tablename in ('checks', 'watches')`);
    return {
      checks: definitions.some((d) => / ON public\.checks USING btree \(created_at\)$/.test(d)),
      pending: definitions.some((d) => / ON public\.watches USING btree \(created_at\) WHERE \(status = 'pending'::text\)$/.test(d)),
    };
  };
  assert.deepEqual(await indexes(), { checks: true, pending: true }, 'the indexes are missing');
  try {
    // Back past this migration, and past any migration of a later ticket.
    for (let n = 0; n < 10 && Object.values(await indexes()).some(Boolean); n += 1) await typeorm('migration:revert');
    assert.deepEqual(await indexes(), { checks: false, pending: false }, 'rolling back did not remove both indexes');
  } finally {
    await typeorm('migration:run');
  }
  assert.deepEqual(await indexes(), { checks: true, pending: true }, 'running the migrations again did not add the indexes');
});

// A failed send is recorded, retried after a wait, and set aside after 5 attempts (ticket #16).
// Alerts are saved with SQL. The sender is woken by its start, its backup timer or a notification.
//
// R1  a failed send records the attempt count and the error, in the transaction that holds the Alert
// R2  it is not retried before its wait ends, and then on the next round: there is no new timer
// R3  the waits are a setting: 1 min, 10 min, 1 h and 6 h by default; zero means the next round
// R4  the 5th failure sets the Alert aside: kept with the time and the last error, logged with its
//     Alert and Watch, never sent again unless revived in the database; the others still go out
// R5  a send that succeeds on a later attempt arrives once
// R6  an unanswered send is given up after about 5 s and counts as an attempt
// R7  all failed sends count alike; a database error does not count
// R8  two senders do not both try one Alert and miscount
// R9  an Alert that failed is not tried again in the same round
// R14 the migration gives the Alerts that exist 0 attempts
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  DESTINATION, INTERVAL, NEVER, SENDER, alertsOf, closePurgeClient, countOf, createSender,
  insertAlert, insertAlertFor, isLockable, messageWith, messages, reset, setInbox, startSender, stopSender,
  waitForOpenSend, waitForSent, withSlowAlertUpdates,
} from './alert-helpers.mjs';
import {
  DELAYS, LONG_WAITS, alertOf, assertRunning, makeDue, notify, secondsUntilDue, setAsideLines, waitForAttempts,
} from './alert-retry-helpers.mjs';
import { closeQueueClient, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, logs, sleep, sql, trySql, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const ago = (seconds) => `now() - interval '${seconds} seconds'`;

test('[R1][R2] a failed send records one attempt and its error, and is not retried before its wait ends', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('fail', alert.email);
  const settings = { [INTERVAL]: 1, [DELAYS]: LONG_WAITS };
  await createSender(settings);
  const failed = await waitForAttempts(alert.watchId, 1, 60_000);
  assert.equal(failed.sent_at, null);
  assert.equal(failed.set_aside_at, null);
  assert.match(failed.last_error ?? '', /500/, 'the error of the send is not recorded');
  const left = await secondsUntilDue(alert.alertId);
  assert.ok(left > 3570 && left <= 3601, `due again in ${left} s, not in 1 hour`);

  // The inbox would accept it now: only the wait holds it back, through timer rounds, a notification
  // and a restart. Another Alert shows that the sender is at work.
  await setInbox('ok');
  const other = await insertAlert();
  await notify();
  await waitForSent(other.watchId);
  await sleep(4000);
  await createSender(settings);
  const later = await insertAlert();
  await waitForSent(later.watchId, 60_000);
  await sleep(3000);
  assert.equal(await countOf(alert.newValue), 0, 'sent before its wait ended');
  assert.equal((await alertOf(alert.watchId)).attempts, 1);

  await makeDue(alert.alertId);
  await messageWith(alert.newValue, 15_000);
  await waitForSent(alert.watchId);
});

test('[R2][R5] the retry comes by itself once the wait has passed, and not before', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('fail', alert.email);
  await createSender({ [INTERVAL]: 1, [DELAYS]: '12,3600,3600,3600' });
  await waitForAttempts(alert.watchId, 1, 60_000);
  const failed = Date.now();
  await setInbox('ok');
  await messageWith(alert.newValue, 30_000);
  const waited = Date.now() - failed;
  assert.ok(waited >= 8000 && waited <= 20_000, `retried after ${waited} ms, not after about 12 s`);
  const sent = await waitForSent(alert.watchId);
  assert.equal(sent.attempts, 1);
  assert.equal(sent.set_aside_at, null);
});

test('[R2] no new timer: after the wait has passed, the Alert waits for the next round', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('fail', alert.email);
  await createSender({ [INTERVAL]: NEVER, [DELAYS]: '2,3600,3600,3600' });
  await waitForAttempts(alert.watchId, 1, 60_000);
  await setInbox('ok');
  await sleep(8000);
  assert.deepEqual(await messages(), [], 'retried without a notification, a start or the backup timer');
  await notify();
  await messageWith(alert.newValue, 10_000);
  await waitForSent(alert.watchId);
});

// Fails one Alert 5 times, ending each wait by hand, and checks the length of each wait.
async function assertWaits(setting, waits) {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('fail', alert.email);
  await createSender({ [INTERVAL]: 1, [DELAYS]: setting });
  for (const [index, wait] of waits.entries()) {
    const failed = await waitForAttempts(alert.watchId, index + 1, 60_000);
    assert.equal(failed.set_aside_at, null, `set aside after ${index + 1} attempts`);
    const left = await secondsUntilDue(alert.alertId);
    assert.ok(left > wait - 30 && left <= wait + 1, `after failure ${index + 1} it is due in ${left} s, not ${wait} s`);
    await makeDue(alert.alertId);
  }
  const last = await waitForAttempts(alert.watchId, 5);
  assert.ok(last.set_aside_at, 'not set aside after the 5th failure');
}

test('[R3][R4] with no setting the waits are 1 min, 10 min, 1 h and 6 h, and the 5th failure is the last', async () => {
  await assertWaits(null, [60, 600, 3600, 21_600]);
});

test('[R3] the waits of the setting are used in their order, up to 86400 seconds', async () => {
  await assertWaits('86400,100,200,300', [86_400, 100, 200, 300]);
});

test('[R3][R4][R9] with zero waits each round tries once; the 5th failure sets the Alert aside for good', async () => {
  await reset();
  const first = await insertAlertFor({ createdAt: ago(300) });
  const second = await insertAlertFor({ createdAt: ago(200) });
  const fine = await insertAlertFor({ createdAt: ago(100) });
  // Both failing Alerts go to the same User's address, so that one behaviour refuses both.
  await sql(`update watches set user_id = '${first.session.userId}' where id = '${second.watchId}'`);
  await setInbox('fail', first.email);
  const settings = { [INTERVAL]: NEVER, [DELAYS]: '0,0,0,0' };
  await createSender(settings);
  await waitForSent(fine.watchId, 60_000);

  for (let round = 1; round <= 5; round += 1) {
    if (round > 1) await notify();
    for (const alert of [first, second]) await waitForAttempts(alert.watchId, round);
    await sleep(2500);
    for (const alert of [first, second]) {
      const row = await alertOf(alert.watchId);
      assert.equal(row.attempts, round, 'tried more than once in a round');
      if (round === 5) continue;
      assert.equal(row.set_aside_at, null, `set aside after ${round} attempts`);
      assert.deepEqual(await setAsideLines(alert), [], 'logged as set aside too early');
    }
  }

  for (const alert of [first, second]) {
    const row = await alertOf(alert.watchId);
    assert.ok(row.set_aside_at, 'not set aside after the 5th failure');
    assert.ok(Math.abs(Date.now() - Date.parse(row.set_aside_at)) < 120_000, `set_aside_at is ${row.set_aside_at}`);
    assert.equal(row.sent_at, null);
    assert.match(row.last_error ?? '', /500/, 'the last error is not kept');
    const lines = await setAsideLines(alert);
    assert.ok(lines.length >= 1,
      `no log line names the Alert and the Watch set aside:\n${(await logs(SENDER)).slice(-2000)}`);
    assert.ok(lines.some((line) => line.includes('ERROR')), `not logged as an error: ${lines[0]}`);
  }

  // Never again by itself, though the inbox accepts it: not on a notification, not after a restart and
  // not when its next attempt time is in the past. Other Alerts go out.
  await setInbox('ok');
  await makeDue(first.alertId);
  const other = await insertAlert();
  await notify();
  await waitForSent(other.watchId);
  await createSender(settings);
  const restarted = await insertAlert();
  await notify();
  await waitForSent(restarted.watchId, 60_000);
  await sleep(3000);
  for (const alert of [first, second]) {
    assert.equal(await countOf(alert.newValue), 0, 'a set-aside Alert was sent');
    const row = await alertOf(alert.watchId);
    assert.equal(row.attempts, 5);
    assert.equal(row.sent_at, null);
  }

  // Revived by hand.
  await sql(`update alerts set set_aside_at = null, attempts = 0, next_attempt_at = now() where id = '${first.alertId}'`);
  await notify();
  await messageWith(first.newValue, 15_000);
  await waitForSent(first.watchId);
  assert.equal(await countOf(first.newValue), 1);
  assert.equal(await countOf(second.newValue), 0);
});

test('[R5] a send that succeeds on the 5th attempt arrives once and is not set aside', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('fail', alert.email);
  await createSender({ [INTERVAL]: 1, [DELAYS]: LONG_WAITS });
  for (let attempts = 1; attempts <= 4; attempts += 1) {
    await waitForAttempts(alert.watchId, attempts, 60_000);
    if (attempts === 4) await setInbox('ok');
    await makeDue(alert.alertId);
  }
  const sent = await waitForSent(alert.watchId);
  assert.equal(sent.attempts, 4);
  assert.equal(sent.set_aside_at, null);
  await sleep(4000);
  assert.equal(await countOf(alert.newValue), 1);
  assert.equal((await messages()).length, 1);
});

test('[R6] an unanswered send is given up after about 5 s and counts as an attempt', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('hang', alert.email);
  await createSender({ [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS });
  await waitForOpenSend(60_000);
  const seen = Date.now();
  const failed = await waitForAttempts(alert.watchId, 1, 20_000);
  const waited = Date.now() - seen;
  assert.ok(waited >= 2500 && waited <= 11_000, `given up after ${waited} ms, not after about 5 s`);
  assert.equal(failed.sent_at, null);
  assert.match(failed.last_error ?? '', /time|abort/i, 'the recorded error does not say that no answer came');
  assert.equal(await countOf(alert.newValue), 0);
  await assertRunning();
});

test('[R1] the failed attempt is recorded in the transaction that locked the Alert for the send', async () => {
  await reset();
  const alert = await insertAlertFor();
  await setInbox('hang', alert.email);
  // For each update of an Alert: how long its transaction had been open.
  await sql(`create table zz_ages (age double precision);
    create function zz_age() returns trigger language plpgsql as $$ begin
      insert into zz_ages values (extract(epoch from clock_timestamp() - now())); return new; end $$;
    create trigger zz_age before update on alerts for each row execute function zz_age()`);
  try {
    await createSender({ [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS });
    await waitForOpenSend(60_000);
    assert.equal(await isLockable(alert.alertId), false, 'the Alert being sent is not locked');
    await waitForAttempts(alert.watchId, 1, 20_000);
    const ages = (await sql('select age from zz_ages')).map(Number);
    assert.ok(ages.length >= 1, 'no update of the Alert was seen');
    for (const age of ages) {
      assert.ok(age >= 4, `recorded in a transaction open for ${age} s: not the one that held it during the send`);
    }
  } finally {
    await stopSender();
    await trySql('drop trigger if exists zz_age on alerts; drop function if exists zz_age(); drop table if exists zz_ages');
  }
});

test('[R7][R4] a refusal, an unreachable service and a rejection all count alike, and the last error is kept', async () => {
  await reset();
  const alert = await insertAlert();
  // The fake shop answers 404 to this: a rejection that would never succeed.
  const rejecting = 'http://fake-shop:8080';
  await createSender({ [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS, [DESTINATION]: rejecting });
  const rejected = await waitForAttempts(alert.watchId, 1, 60_000);
  assert.match(rejected.last_error ?? '', /404/);

  // Nothing listens on this port.
  await makeDue(alert.alertId);
  await createSender({ [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS, [DESTINATION]: 'http://fake-inbox:9' });
  const unreachable = await waitForAttempts(alert.watchId, 2, 60_000);
  assert.ok(unreachable.last_error, 'the error is not recorded');
  assert.ok(!unreachable.last_error.includes('404'), `the older error is kept: ${unreachable.last_error}`);

  await makeDue(alert.alertId);
  await createSender({ [INTERVAL]: 1, [DELAYS]: '0,0,0,0', [DESTINATION]: rejecting });
  const last = await waitForAttempts(alert.watchId, 5, 60_000);
  assert.ok(last.set_aside_at, 'a rejected Alert is not set aside after 5 attempts');
  assert.match(last.last_error, /404/);
  await sleep(4000);
  assert.equal((await alertOf(alert.watchId)).attempts, 5);
});

test('[R7] a database error while marking an Alert sent counts no attempt, and it is retried without limit', async () => {
  await reset();
  await startSender({ [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS });
  const alert = await insertAlert();
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused mark'; end $$;
    create trigger zz_refuse before update on alerts for each row when (new.sent_at is not null)
    execute function zz_refuse()`);
  try {
    // More rounds than the 5 attempts that a failing send gets.
    for (let round = 1; round <= 7; round += 1) {
      await notify();
      await waitFor(`email ${round}`, async () => (await countOf(alert.newValue)) >= round, 20_000);
    }
    await sleep(2000);
    const row = await alertOf(alert.watchId);
    assert.equal(row.attempts, 0, 'a database error was counted as an attempt');
    assert.equal(row.set_aside_at, null);
    assert.equal(row.last_error, null);
    assert.equal(row.sent_at, null);
    await assertRunning();
  } finally {
    await trySql('drop trigger if exists zz_refuse on alerts; drop function if exists zz_refuse()');
  }
  await notify();
  await waitForSent(alert.watchId);
});

test('[R8] two senders running together count each failed Alert once', async () => {
  await reset();
  const alerts = [];
  for (let n = 0; n < 8; n += 1) alerts.push(await insertAlert());
  await setInbox('fail');
  try {
    await withSlowAlertUpdates(0.5, async () => {
      await createSender({ [INTERVAL]: 1, [DELAYS]: LONG_WAITS }, { scale: 2 });
      const { stdout } = await composeOk(['ps', '-q', '--status', 'running', SENDER], { files: withShop() });
      assert.equal(stdout.trim().split('\n').length, 2, 'there are not two running senders');
      for (const { watchId } of alerts) await waitForAttempts(watchId, 1, 60_000);
      // Several more rounds of both.
      await sleep(5000);
    });
    for (const { watchId } of alerts) assert.equal((await alertOf(watchId)).attempts, 1);
  } finally {
    await stopSender();
  }
});

// Reverts migrations: keep this test last.
test('[R14] the migration gives the Alerts that exist 0 attempts, and the unsent ones are still sent', async () => {
  await reset();
  const columns = () =>
    sql(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'alerts'`);
  const added = ['attempts', 'next_attempt_at', 'set_aside_at', 'last_error'];
  for (const name of added) assert.ok((await columns()).includes(name), `alerts has no ${name} column`);

  const typeorm = (args) => composeOk(['run', '--rm', '--no-deps', 'migrate', ...args], { files: withShop() });
  for (let reverted = 0; reverted < 10 && (await columns()).includes('attempts'); reverted += 1) {
    await typeorm(['npx', 'typeorm', 'migration:revert', '-d', 'dist/database/data-source.js']);
  }
  const older = await columns();
  assert.ok(older.includes('sent_at'), 'reverting removed more than the new columns');
  for (const name of added) assert.ok(!older.includes(name), `reverting kept the ${name} column`);

  const unsent = await insertAlert();
  const sent = await insertAlert();
  await sql(`update alerts set sent_at = now() where id = '${sent.alertId}'`);
  await typeorm(['npm', 'run', 'migration:run']);

  for (const alert of [unsent, sent]) {
    const [row] = await alertsOf(alert.watchId);
    assert.equal(row.attempts, 0);
    assert.equal(row.set_aside_at, null);
    assert.equal(row.last_error, null);
  }
  await createSender({ [INTERVAL]: NEVER });
  await messageWith(unsent.newValue, 60_000);
  await waitForSent(unsent.watchId);
  await sleep(2000);
  assert.equal((await messages()).length, 1);
});

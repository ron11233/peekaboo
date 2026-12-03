// The Alert sender (ticket #15). Alerts are saved with SQL, without any notification, so a running
// sender finds them only when it starts or on its backup timer.
//
// R8  the sender locks one unsent Alert, skipping locked ones, sends it, then marks it sent
// R9  two senders together send each Alert once
// R10 the destination is the one of the setting
// R12 unnotified Alerts are sent when the sender starts and by the backup timer: a setting, 30
//     seconds by default
// R14 a refused, unanswered or impossible send stays unsent and is logged, the others are sent, and it
//     is sent once the inbox recovers; an unanswered send is given up after 5 seconds
// R15 oldest Alert first
// R16 on shutdown the sender finishes the current Alert and exits; an idle one exits at once
// R17 deleting a Watch erases its unsent Alerts, which are never sent; a deletion during a send waits
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  DESTINATION, INBOX_SERVICE, INTERVAL, NEVER, SENDER, alertsOf, assertUnsent, closePurgeClient, countOf,
  createSender, failureLogged, insertAlert, insertAlertFor, isLockable, lockAlert, messageWith, messages, reset, setInbox,
  startSender, stopSender, waitForInbox, waitForOpenSend, waitForSent, withSlowAlertUpdates,
} from './alert-helpers.mjs';
import { assertStatus, request } from './auth-helpers.mjs';
import { closeQueueClient, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, logs, sleep, sql, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient, idOf } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const ago = (seconds) => `now() - interval '${seconds} seconds'`;
const deleteWatch = (session, id) =>
  request('DELETE', `/watches/${id}`, { headers: { authorization: `Bearer ${session.accessToken}` } });

test('[R8][R12] an Alert saved while the sender was stopped is sent at startup, once, and then marked sent', async () => {
  await reset();
  const alert = await insertAlert();
  await sleep(2000);
  await assertUnsent(alert.watchId);
  assert.deepEqual(await messages(), []);
  await createSender({ [INTERVAL]: NEVER });
  await messageWith(alert.newValue, 60_000);
  const sent = await waitForSent(alert.watchId);
  assert.ok(Date.parse(sent.sent_at) >= Date.parse(sent.created_at), `sent_at ${sent.sent_at} is before it was created`);
  await sleep(3000);
  assert.equal((await messages()).length, 1);
});

test('[R12] the backup timer of the set interval sends an Alert saved without a notification', async () => {
  await reset();
  await startSender({ [INTERVAL]: 2 });
  for (let round = 0; round < 2; round += 1) {
    const alert = await insertAlert();
    await messageWith(alert.newValue, 8000);
    await waitForSent(alert.watchId);
  }
});

test('[R12] with a long backup interval, nothing is sent without a notification', async () => {
  await reset();
  await startSender();
  const alert = await insertAlert();
  await sleep(40_000);
  assert.deepEqual(await messages(), []);
  await assertUnsent(alert.watchId);
  assert.equal((await inspect(SENDER)).State.Status, 'running');
});

test('[R12] with no setting the backup timer runs every 30 seconds', async () => {
  await reset();
  await startSender({ [INTERVAL]: null });
  const saved = Date.now();
  const alert = await insertAlert();
  await messageWith(alert.newValue, 40_000);
  const waited = Date.now() - saved;
  assert.ok(waited >= 20_000, `the Alert was sent after ${waited} ms, before the timer of 30 s`);
});

test('[R15] Alerts are sent oldest first', async () => {
  await reset();
  const middle = await insertAlert({ createdAt: ago(200) });
  const newest = await insertAlert({ createdAt: ago(100) });
  const oldest = await insertAlert({ createdAt: ago(300) });
  await createSender({ [INTERVAL]: NEVER });
  await messageWith(newest.newValue, 60_000);
  await sleep(1000);
  const sent = (await messages()).map((message) =>
    [oldest, middle, newest].findIndex((alert) => message.text.includes(alert.newValue)));
  assert.deepEqual(sent, [0, 1, 2]);
});

test('[R8] a locked Alert is skipped while the others are sent, and is sent after it is released', async () => {
  await reset();
  const locked = await insertAlert({ createdAt: ago(300) });
  const free = await insertAlert({ createdAt: ago(200) });
  const { finished } = await lockAlert(locked.alertId, 45);
  await createSender({ [INTERVAL]: 2 });
  await waitForSent(free.watchId);
  assert.equal(await countOf(free.newValue), 1);
  assert.equal(await countOf(locked.newValue), 0, 'a locked Alert was sent');
  assert.equal(await isLockable(locked.alertId), false, 'the lock ended too early: this test proves nothing');
  assert.equal((await finished).code, 0, 'the locking transaction failed');
  await waitForSent(locked.watchId);
  assert.equal(await countOf(locked.newValue), 1);
  assert.equal(await countOf(free.newValue), 1);
});

test('[R8][R14] an unanswered send locks only its Alert, stays unsent, is given up after about 5 s and does not block the next', async () => {
  await reset();
  const hung = await insertAlertFor({ createdAt: ago(300) });
  const other = await insertAlertFor({ createdAt: ago(200) });
  await setInbox('hang', hung.email);
  await createSender({ [INTERVAL]: 3 });
  await waitForOpenSend(60_000);
  const seen = Date.now();
  assert.equal(await isLockable(hung.alertId), false, 'the Alert being sent is not locked');
  assert.equal(await isLockable(other.alertId), true, 'more than one Alert is locked');
  await assertUnsent(hung.watchId, 'the Alert was marked sent before the send ended');

  await messageWith(other.newValue, 20_000);
  const waited = Date.now() - seen;
  assert.ok(waited >= 2500 && waited <= 11_000, `the next Alert came ${waited} ms after the unanswered send, not about 5 s`);
  await waitForSent(other.watchId);
  await assertUnsent(hung.watchId);
  assert.equal(await countOf(hung.newValue), 0);

  await setInbox('ok');
  await messageWith(hung.newValue, 20_000);
  await waitForSent(hung.watchId);
  await sleep(5000);
  assert.equal(await countOf(hung.newValue), 1);
  assert.equal(await countOf(other.newValue), 1);
});

test('[R14] a refused send stays unsent and is logged, the others are sent, and it is sent once the inbox accepts it', async () => {
  await reset();
  const refused = await insertAlertFor({ createdAt: ago(300) });
  const others = [await insertAlertFor({ createdAt: ago(200) }), await insertAlertFor({ createdAt: ago(100) })];
  await setInbox('fail', refused.email);
  // The interval and the waits keep the refused Alert below 5 failed attempts, the limit of ticket #16.
  await createSender({ [INTERVAL]: 5 });
  for (const other of others) await waitForSent(other.watchId, 60_000);
  // At least one more round.
  await sleep(6000);
  await assertUnsent(refused.watchId);
  assert.equal((await messages()).length, 2);
  assert.ok(await failureLogged(refused),
    `the failed send is not logged with its Alert or Watch:\n${(await logs(SENDER)).slice(-1500)}`);
  assert.equal((await inspect(SENDER)).State.Status, 'running');

  await setInbox('ok');
  await waitForSent(refused.watchId);
  await sleep(5000);
  assert.equal(await countOf(refused.newValue), 1);
  assert.equal((await messages()).length, 3);
});

test('[R14] while the inbox is down nothing is marked sent, and the Alerts are sent when it is back', async () => {
  await reset();
  // As above, fewer than 5 attempts fail while the inbox is down.
  await startSender({ [INTERVAL]: 5 });
  let alert;
  await composeOk(['stop', INBOX_SERVICE], { files: withShop() });
  try {
    alert = await insertAlert();
    await sleep(8000);
    await assertUnsent(alert.watchId);
    assert.equal((await inspect(SENDER)).State.Status, 'running');
  } finally {
    await composeOk(['start', INBOX_SERVICE], { files: withShop() });
    await waitForInbox();
  }
  await messageWith(alert.newValue);
  await waitForSent(alert.watchId);
});

test('[R10] the sender posts to the address of its setting', async () => {
  await reset();
  const alert = await insertAlert();
  // Nothing listens on this port.
  await createSender({ [INTERVAL]: 5, [DESTINATION]: 'http://fake-inbox:9' });
  await waitFor('the failed send to be logged', () => failureLogged(alert), 60_000);
  await assertUnsent(alert.watchId);
  assert.deepEqual(await messages(), []);
  await createSender({ [INTERVAL]: 5 });
  await messageWith(alert.newValue, 60_000);
  await waitForSent(alert.watchId);
});

test('[R9] two senders running together send each Alert exactly once', async () => {
  await reset();
  const alerts = [];
  for (let n = 0; n < 12; n += 1) alerts.push(await insertAlert());
  try {
    await withSlowAlertUpdates(0.5, async () => {
      await createSender({ [INTERVAL]: 1 }, { scale: 2 });
      const { stdout } = await composeOk(['ps', '-q', '--status', 'running', SENDER], { files: withShop() });
      assert.equal(stdout.trim().split('\n').length, 2, 'there are not two running senders');
      await waitFor('every Alert to be marked sent', async () =>
        (await sql('select count(*) from alerts where sent_at is null'))[0] === '0', 90_000);
      await sleep(4000);
    });
    const received = await messages();
    assert.equal(received.length, alerts.length);
    for (const { newValue } of alerts) {
      assert.equal(received.filter((message) => message.text.includes(newValue)).length, 1, `${newValue} was not sent once`);
    }
  } finally {
    await stopSender();
  }
});

test('[R16] on shutdown the sender finishes the current Alert, starts no other and exits', async () => {
  await reset();
  const current = await insertAlert({ createdAt: ago(300) });
  const next = await insertAlert({ createdAt: ago(200) });
  await withSlowAlertUpdates(5, async () => {
    await createSender({ [INTERVAL]: NEVER });
    await messageWith(current.newValue, 60_000);
    // A long grace period, so that a sender that does not stop by itself is killed late and noticed.
    await composeOk(['stop', '-t', '30', SENDER], { files: withShop() });
  });
  const { State } = await inspect(SENDER);
  assert.equal(State.Status, 'exited');
  assert.notEqual(State.ExitCode, 137, 'the sender had to be killed');
  const [alert] = await alertsOf(current.watchId);
  assert.ok(alert.sent_at, 'the current Alert was not finished');
  await assertUnsent(next.watchId);
  assert.equal((await messages()).length, 1);
});

test('[R16] an idle sender exits promptly on shutdown', async () => {
  await reset();
  await startSender();
  assert.equal((await inspect(SENDER)).State.Status, 'running');
  const asked = Date.now();
  await composeOk(['stop', '-t', '30', SENDER], { files: withShop() });
  assert.ok(Date.now() - asked < 15_000, `stopping took ${Date.now() - asked} ms`);
  const { State } = await inspect(SENDER);
  assert.equal(State.Status, 'exited');
  assert.notEqual(State.ExitCode, 137, 'the sender had to be killed');
});

test('[R17] deleting a Watch erases its unsent Alerts and they are never sent', async () => {
  await reset();
  const deleted = await insertAlertFor();
  const kept = await insertAlertFor();
  assertStatus(await deleteWatch(deleted.session, deleted.watchId), 204, 'delete');
  assert.deepEqual(await alertsOf(deleted.watchId), []);
  await createSender({ [INTERVAL]: 2 });
  await waitForSent(kept.watchId, 60_000);
  await sleep(5000);
  assert.equal(await countOf(deleted.newValue), 0);
  assert.equal((await messages()).length, 1);
});

test('[R17] deleting a Watch while its Alert is being sent waits for the send, then erases it', async () => {
  await reset();
  const alert = await insertAlertFor();
  await withSlowAlertUpdates(6, async () => {
    await createSender({ [INTERVAL]: 2 });
    await messageWith(alert.newValue, 60_000);
    const asked = Date.now();
    const response = await deleteWatch(alert.session, alert.watchId);
    assertStatus(response, 204, 'delete');
    assert.ok(Date.now() - asked >= 2000, `the deletion did not wait: ${Date.now() - asked} ms`);
  });
  assert.deepEqual(await sql(`select id from watches where ${idOf(alert.watchId)}`), []);
  assert.deepEqual(await alertsOf(alert.watchId), []);
  await sleep(4000);
  assert.equal(await countOf(alert.newValue), 1);
  assert.equal((await inspect(SENDER)).State.Status, 'running');
});

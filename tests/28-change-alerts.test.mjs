// A Change sends an Alert (ticket #15): from the check worker's save to the email. The scheduler
// stays stopped and tests send plain-check jobs themselves. The first test uses the stack exactly as
// compose.yaml starts it. The others run their own check worker with a short second look, and an
// Alert sender whose backup interval is so long that only notifications, starts and reconnects wake it.
//
// R1  the Alert is saved in the same transaction as the Check, the Change and the new Baseline
// R2  an Alert has a Watch, the type "change", its Change, a created time and a sent time that is null
//     while unsent; one Alert per Change at most; erased with its Change or Watch
// R3  Changes recorded before this ticket get no Alert
// R4  the email shows the old value, new value and page link, and goes to that User's email only
// R5  the subject is "Peekaboo: a change on <host name>"
// R9  one email per Change: a repeated Check job and a sender restart add none; a flicker and an
//     unchanged value give none
// R10 emails go over HTTP to the fake inbox
// R11 a notification wakes the sender: the email comes within seconds
// R12 an Alert saved while the sender was stopped is sent when it starts
// R13 after the listening connection is cut, the sender listens again and checks the table
// R14 a failed send is retried at the next notification
// R15 a failed Alert is skipped for the rest of its round; a notification during a round gives another
// R19 compose.yaml itself (no override) starts the sender and the fake inbox
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  INTERVAL, NEVER, SENDER, alertsOf, assertUnsent, changeIdsOf, clearInbox, closePurgeClient, countOf,
  createSender, insertAlert, insertChange, isLockable, messageWith, messages, messagesTo, ownedBy, purgePlainQueue,
  quietStack, reset, senderAddress, setInbox, startSender, startedStack, stopSender, waitForOpenSend, waitForSent,
} from './alert-helpers.mjs';
import { signIn } from './auth-helpers.mjs';
import { closeQueueClient, html, setPage, watchRow, withShop } from './first-check-helpers.mjs';
import {
  cleanup, compose, composeOk, inspect, logs, sleep, sql, trySql, waitFor, withSettings,
} from './helpers.mjs';
import {
  checksOf, closeSchedulerQueueClient, dueText, idOf, insertWatch, plainQueueCounts, sendPlainJob,
  waitForPlainQueueEmpty,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

// A User with an Active Watch on a fake page that shows `value`, with the Baseline given.
async function watchShowing(value, baseline) {
  const session = await signIn();
  const page = await setPage(html(`<span id="t">${value}</span>`));
  const id = await insertWatch({ address: page.address, baseline });
  await ownedBy(session, id);
  return { id, page, email: session.account.email };
}
const jobFor = async (id) => ({ watchId: id, dueAt: await dueText(id) });
// The second look decides, so that a Change is recorded at once.
const secondJobFor = async (id) => ({ ...(await jobFor(id)), secondLook: true });

const checksAfter = (id, count = 1, timeout = 60_000) =>
  waitFor(`${count} Check(s) of ${id}`, async () => (await checksOf(id)).length >= count, timeout);
async function makeChange(id) {
  await sendPlainJob(await secondJobFor(id));
  await checksAfter(id);
}

// The check worker with a 3 second second look, shared by the tests after the first.
let worker;
const checkWorker = () =>
  (worker ??= (async () => {
    await quietStack();
    await withSettings('check-worker', { SECOND_LOOK_DELAY_SECONDS: '3' }, (files) =>
      composeOk(['up', '-d', '--no-deps', '--force-recreate', 'check-worker'], { files: withShop(files) }));
  })());

async function fresh() {
  await checkWorker();
  await reset();
  await purgePlainQueue();
}

// This test must stay first: it uses the services as compose.yaml configures them.
test('[R4][R10][R19] on the stack as compose.yaml starts it, a Change on a page arrives in the fake inbox', async () => {
  await startedStack();
  try {
    await composeOk(['stop', 'scheduler'], { files: withShop() });
    await clearInbox();
    const { id, email } = await watchShowing('21.50 EUR', '19.99 EUR');
    await sendPlainJob(await jobFor(id));
    const message = await messageWith('21.50 EUR', 90_000);
    assert.equal(message.to, email);
    assert.ok(message.text.includes('19.99 EUR'), 'the old value is missing');
    assert.equal((await inspect(SENDER)).State.Status, 'running');
  } finally {
    await sql('delete from watches');
  }
});

test('[R1][R2] a Change saves one unsent Alert of type "change" for that Watch and Change', async () => {
  await fresh();
  const { id } = await watchShowing('B', 'A');
  const before = Date.now();
  await makeChange(id);
  const alerts = await alertsOf(id);
  assert.equal(alerts.length, 1);
  const [alert] = alerts;
  assert.equal(alert.type, 'change');
  assert.equal(alert.watch_id, id);
  assert.deepEqual([alert.change_id], await changeIdsOf(id));
  assert.equal(alert.sent_at, null);
  assert.ok(Math.abs(Date.parse(alert.created_at) - before) < 120_000, `created_at is ${alert.created_at}`);
});

test('[R1] when saving the Alert fails, no Check, Change or new Baseline is saved, and no email is sent', async () => {
  await fresh();
  await startSender();
  const { id } = await watchShowing('value B', 'value A');
  const job = await secondJobFor(id);
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused alert'; end $$;
    create trigger zz_refuse before insert on alerts for each row execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await waitFor('the check worker to hit the refusal', async () => (await logs('check-worker')).includes('zz refused alert'), 30_000);
    await sleep(2000);
    const { waiting, inFlight } = await plainQueueCounts();
    assert.equal(waiting + inFlight, 1, 'the failed job was deleted');
    assert.deepEqual(await checksOf(id), [], 'the Check was saved without the Alert');
    assert.deepEqual(await changeIdsOf(id), [], 'the Change was saved without the Alert');
    assert.equal((await watchRow(id)).baseline, 'value A', 'the Baseline moved without the Alert');
    assert.deepEqual(await alertsOf(id), []);
    assert.deepEqual(await messages(), []);
  } finally {
    await trySql('drop trigger if exists zz_refuse on alerts; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await waitForSent(id, 60_000);
  assert.equal((await changeIdsOf(id)).length, 1);
  assert.equal((await watchRow(id)).baseline, 'value B');
  assert.equal(await countOf('value B'), 1);
  // The failed job would only come back after the visibility timeout.
  await purgePlainQueue();
});

test('[R1] when saving the new Baseline fails, no Alert is saved either', async () => {
  await fresh();
  const { id } = await watchShowing('B', 'A');
  const job = await secondJobFor(id);
  assert.deepEqual(await alertsOf(id), []);
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused baseline'; end $$;
    create trigger zz_refuse before update on watches for each row
    when (old.baseline is distinct from new.baseline) execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await waitFor('the check worker to hit the refusal', async () => (await logs('check-worker')).includes('zz refused baseline'), 30_000);
    await sleep(2000);
    assert.deepEqual(await alertsOf(id), [], 'the Alert was saved without the rest');
  } finally {
    await trySql('drop trigger if exists zz_refuse on watches; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await checksAfter(id);
  assert.equal((await alertsOf(id)).length, 1);
  await purgePlainQueue();
});

test('[R2] the database allows only one Alert per Change, and erases it with its Change or Watch', async () => {
  await fresh();
  const first = await insertAlert();
  const second = await insertAlert();
  const again = await trySql(`insert into alerts (watch_id, type, change_id)
    values ('${first.watchId}', 'change', '${first.changeId}')`);
  assert.notEqual(again.code, 0, 'a second Alert for the same Change was accepted');
  assert.match(again.output, /unique|duplicate/i);
  // A further Change of the same Watch gets its own Alert.
  const next = await insertChange(first.watchId);
  await sql(`insert into alerts (watch_id, type, change_id) values ('${first.watchId}', 'change', '${next}')`);
  assert.equal((await alertsOf(first.watchId)).length, 2);

  await sql(`delete from changes where id = '${next}'`);
  assert.deepEqual((await alertsOf(first.watchId)).map((alert) => alert.change_id), [first.changeId]);
  await sql(`delete from watches where ${idOf(first.watchId)}`);
  assert.deepEqual(await alertsOf(first.watchId), []);
  assert.equal((await alertsOf(second.watchId)).length, 1);
});

test('[R4][R5][R10][R11] with a long backup interval, a Change emails its own User within seconds', async () => {
  await fresh();
  await startSender();
  const one = await watchShowing('21.50 EUR', '19.99 EUR');
  const other = await watchShowing('In stock', 'Sold out');
  await makeChange(one.id);
  let message = await messageWith('21.50 EUR', 8000);
  assert.equal(message.to, one.email);
  assert.equal(message.subject, 'Peekaboo: a change on fake-shop');
  for (const part of [message.text, message.html]) {
    for (const shown of ['19.99 EUR', '21.50 EUR', one.page.address]) {
      assert.ok(part.includes(shown), `${shown} is missing from: ${part.slice(0, 500)}`);
    }
  }
  await waitForSent(one.id);
  assert.equal((await messages()).length, 1, 'someone else got an email too');

  await makeChange(other.id);
  message = await messageWith('In stock', 8000);
  assert.equal(message.to, other.email);
  assert.ok(message.text.includes('Sold out'));
  assert.equal((await messagesTo(one.email)).length, 1);
  assert.equal((await messagesTo(other.email)).length, 1);
  assert.ok(!JSON.stringify(await messagesTo(other.email)).includes('21.50'), 'another User\'s Change was shown');
});

test('[R9] a repeated Check job and a sender restart add no email', async () => {
  await fresh();
  await startSender();
  const { id, page } = await watchShowing('value B', 'value A');
  const job = await secondJobFor(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await waitForSent(id, 60_000);
  await waitForPlainQueueEmpty();
  await setPage(html('<span id="t">value C</span>'), { path: page.path });
  await sendPlainJob(job);
  await waitForPlainQueueEmpty();
  await sleep(3000);
  assert.equal((await alertsOf(id)).length, 1);
  assert.equal((await messages()).length, 1);

  await stopSender();
  const later = await insertAlert();
  await createSender({ [INTERVAL]: 2 });
  await waitForSent(later.watchId, 60_000);
  // Several backup rounds.
  await sleep(5000);
  assert.equal(await countOf('value B'), 1, 'the sent Alert was sent again');
  assert.equal(await countOf(later.newValue), 1);
  assert.equal((await messages()).length, 2);
});

test('[R9] a flicker and an unchanged value give no Alert and no email, while a lasting Change does', async () => {
  await fresh();
  await startSender();
  const flicker = await watchShowing('glitch', 'steady');
  const same = await watchShowing('kept', 'kept');
  await sendPlainJob(await jobFor(same.id));
  await sendPlainJob(await jobFor(flicker.id));
  await waitFor('the first look', async () => {
    const { delayed } = await plainQueueCounts();
    return delayed === 1;
  }, 20_000);
  await setPage(html('<span id="t">steady</span>'), { path: flicker.page.path });
  await checksAfter(flicker.id);
  await checksAfter(same.id);
  assert.deepEqual((await checksOf(flicker.id)).map((check) => check.result), ['unchanged'], 'it was no flicker');

  const real = await watchShowing('lasting new', 'lasting old');
  await sendPlainJob(await jobFor(real.id));
  await messageWith('lasting new', 60_000);
  assert.deepEqual(await alertsOf(flicker.id), []);
  assert.deepEqual(await alertsOf(same.id), []);
  assert.equal((await messages()).length, 1);
});

test('[R12] a Change recorded while the sender is stopped is emailed when it starts', async () => {
  await fresh();
  const { id, email } = await watchShowing('found while down', 'before');
  await makeChange(id);
  await sleep(2000);
  await assertUnsent(id);
  assert.deepEqual(await messages(), []);
  await createSender({ [INTERVAL]: NEVER });
  const message = await messageWith('found while down', 60_000);
  assert.equal(message.to, email);
  await waitForSent(id);
});

test('[R13] after the listening connection is cut, a waiting Alert and later Changes are still sent promptly', async () => {
  await fresh();
  await startSender();
  const waiting = await insertAlert();
  // No notification and a long interval: nothing sends it yet.
  await sleep(4000);
  assert.deepEqual(await messages(), []);

  const [cut] = await sql(`select count(*) from (select pg_terminate_backend(pid) from pg_stat_activity
    where client_addr = '${await senderAddress()}') t`);
  assert.ok(Number(cut) >= 1, 'the sender had no database connection to cut');
  await messageWith(waiting.newValue, 20_000);
  await waitForSent(waiting.watchId);

  await sleep(2000);
  for (const value of ['after the cut', 'and once more']) {
    const { id } = await watchShowing(value, 'before the cut');
    await makeChange(id);
    await messageWith(value, 8000);
    await waitForSent(id);
  }
  assert.equal((await messages()).length, 3);
  assert.equal((await inspect(SENDER)).State.Status, 'running');
});

test('[R14][R15] a failed Alert is not retried at once, and is sent at the next notification', async () => {
  await fresh();
  await startSender();
  const failing = await watchShowing('refused value', 'old');
  await setInbox('fail', failing.email);
  await makeChange(failing.id);
  const [attempted] = await alertsOf(failing.id);
  await waitFor('the failed send to be logged', async () => {
    const output = await logs(SENDER);
    return output.includes(attempted.id) || output.includes(failing.id);
  }, 20_000);
  await sleep(5000);
  await assertUnsent(failing.id);
  await setInbox('ok');
  await sleep(5000);
  assert.deepEqual(await messages(), [], 'the failed Alert was retried without a notification or the timer');

  const next = await watchShowing('next value', 'old');
  await makeChange(next.id);
  await messageWith('next value', 8000);
  await messageWith('refused value', 8000);
  await waitForSent(failing.id);
  await waitForSent(next.id);
  assert.equal((await messages()).length, 2);
});

test('[R15] a notification that arrives during a round causes another round', async () => {
  await fresh();
  await startSender();
  const hung = await watchShowing('hung value', 'old');
  const meanwhile = await watchShowing('meanwhile value', 'old');
  const meanwhileJob = await secondJobFor(meanwhile.id);
  await setInbox('hang', hung.email);
  await sendPlainJob(await secondJobFor(hung.id));
  await waitForOpenSend();
  await sendPlainJob(meanwhileJob);
  await checksAfter(meanwhile.id, 1, 5000);
  const [held] = await alertsOf(hung.id);
  assert.equal(await isLockable(held.id), false, 'the round had ended before the notification: this test proves nothing');
  // The send already in progress stays unanswered; later ones are accepted.
  await setInbox('ok');
  await messageWith('meanwhile value', 20_000);
  // Only a further round can send the one that was given up on.
  await messageWith('hung value', 20_000);
  await waitForSent(hung.id);
});

// Reverts migrations: keep this test last.
test('[R3] the migration gives Changes recorded before it no Alert', async () => {
  await fresh();
  await composeOk(['stop', 'check-worker'], { files: withShop() });
  const table = async () => (await sql(`select coalesce(to_regclass('public.alerts')::text, '')`))[0] ?? '';
  assert.equal(await table(), 'alerts', 'there is no alerts table');
  const typeorm = (args) => composeOk(['run', '--rm', '--no-deps', 'migrate', ...args], { files: withShop() });
  for (let reverted = 0; reverted < 10 && (await table()) !== ''; reverted += 1) {
    await typeorm(['npx', 'typeorm', 'migration:revert', '-d', 'dist/database/data-source.js']);
  }
  assert.equal(await table(), '', 'reverting did not remove the alerts table');

  const old = await insertWatch();
  await insertChange(old, 'long ago', 'also long ago');
  await typeorm(['npm', 'run', 'migration:run']);
  assert.equal(await table(), 'alerts');
  assert.deepEqual(await alertsOf(old), []);

  const later = await insertAlert();
  await createSender({ [INTERVAL]: NEVER });
  await messageWith(later.newValue, 60_000);
  await sleep(2000);
  assert.equal((await messages()).length, 1);
  const migrated = await compose(['run', '--rm', '--no-deps', 'migrate'], { files: withShop() });
  assert.equal(migrated.code, 0, migrated.output);
});

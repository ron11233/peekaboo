// Pausing the Alert sender, the duplicate after a crash, and refused settings (ticket #16).
//
// R10 while paused nothing is sent, no attempt is counted and the sender says it is paused; after
//     unpausing, the due Alerts go out oldest first
// R11 compose.yaml lets the pause be set from the shell or the optional .env file; by default it is off
// R12 a crash between sending and committing sends the same email again, then the Alert is marked
//     sent; the crash counts no attempt
// R13 an invalid pause or wait setting stops the sender from starting
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  INTERVAL, NEVER, SENDER, alertsOf, assertUnsent, closePurgeClient, createSender, insertAlert, messageWith,
  messages, reset, senderAddress, setInbox, stopSender, waitForSent, withSlowAlertUpdates,
} from './alert-helpers.mjs';
import {
  DELAYS, LONG_WAITS, PAUSED, alertOf, assertRefused, assertRunning, notify, waitForPaused,
} from './alert-retry-helpers.mjs';
import { closeQueueClient, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, inspect, sleep, sql, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const ago = (seconds) => `now() - interval '${seconds} seconds'`;
// Which of these Alerts each email in the inbox is about, in the order of arrival.
const arrivals = async (alerts) =>
  (await messages()).map((message) => alerts.findIndex((alert) => message.text.includes(alert.newValue)));

test('[R10] a paused sender stays up and sends nothing; after unpausing the Alerts go out oldest first', async () => {
  await reset();
  const middle = await insertAlert({ createdAt: ago(200) });
  const oldest = await insertAlert({ createdAt: ago(300) });
  await createSender({ [PAUSED]: 'true', [INTERVAL]: 1 });
  await waitForPaused();
  const newest = await insertAlert({ createdAt: ago(100) });
  await notify();
  // Several rounds of the backup timer.
  await sleep(6000);
  assert.deepEqual(await messages(), []);
  for (const alert of [oldest, middle, newest]) await assertUnsent(alert.watchId);
  await assertRunning();

  await createSender({ [PAUSED]: 'false', [INTERVAL]: NEVER });
  for (const alert of [oldest, middle, newest]) await waitForSent(alert.watchId, 60_000);
  assert.deepEqual(await arrivals([oldest, middle, newest]), [0, 1, 2]);
});

test('[R10] pausing counts no attempt; unpausing sends only the due Alerts, by age and not by next attempt', async () => {
  await reset();
  // The oldest was tried before and its wait ended just now, later than the others were created.
  const retried = await insertAlert({ createdAt: ago(500) });
  const waiting = await insertAlert({ createdAt: ago(400) });
  const aside = await insertAlert({ createdAt: ago(350) });
  const fresh = await insertAlert({ createdAt: ago(300) });
  await sql(`update alerts set attempts = 2, next_attempt_at = now(), last_error = 'zz' where id = '${retried.alertId}';
    update alerts set attempts = 1, next_attempt_at = now() + interval '1 hour', last_error = 'zz' where id = '${waiting.alertId}';
    update alerts set attempts = 5, set_aside_at = now(), last_error = 'zz' where id = '${aside.alertId}'`);
  const state = async () => {
    const rows = [];
    for (const alert of [retried, waiting, aside, fresh]) rows.push(await alertOf(alert.watchId));
    return rows;
  };
  const before = await state();

  // Any attempt would fail and be counted.
  await setInbox('fail');
  await createSender({ [PAUSED]: 'true', [INTERVAL]: 1, [DELAYS]: '0,0,0,0' });
  await waitForPaused();
  await notify();
  await sleep(6000);
  assert.deepEqual(await state(), before, 'a paused sender changed an Alert');

  await setInbox('ok');
  await createSender({ [PAUSED]: 'false', [INTERVAL]: 1, [DELAYS]: LONG_WAITS });
  for (const alert of [retried, fresh]) await waitForSent(alert.watchId, 60_000);
  await sleep(3000);
  assert.deepEqual(await arrivals([retried, fresh]), [0, 1]);
  for (const alert of [waiting, aside]) await assertUnsent(alert.watchId);
});

// The sender as compose.yaml alone configures it: no override file.
const upAsConfigured = (options = []) =>
  composeOk([...options, 'up', '-d', '--no-deps', '--force-recreate', SENDER], { files: withShop() });

async function assertPausedByCompose(options) {
  const alert = await insertAlert();
  await upAsConfigured(options);
  await waitForPaused();
  await sleep(3000);
  assert.deepEqual(await messages(), []);
  await assertUnsent(alert.watchId);
  return alert;
}

test('[R11] the pause can be set from the shell, and it is off when nothing sets it', async () => {
  await reset();
  let alert;
  process.env[PAUSED] = 'true';
  try {
    alert = await assertPausedByCompose();
  } finally {
    delete process.env[PAUSED];
  }
  await upAsConfigured();
  await waitForSent(alert.watchId, 60_000);
});

test('[R11] the pause can be set from the optional .env file', async () => {
  await reset();
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  // Read the same way as a `.env` file next to compose.yaml, without touching the repository.
  const envFile = join(directory, 'test.env');
  writeFileSync(envFile, `${PAUSED}=true\n`);
  try {
    await assertPausedByCompose(['--env-file', envFile]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('[R12][R7] a sender killed after sending and before committing sends the same email again', async () => {
  await reset();
  const alert = await insertAlert();
  // Marking it sent takes long enough to kill the sender in the middle of it.
  await withSlowAlertUpdates(10, async () => {
    await createSender({ [INTERVAL]: NEVER });
    await messageWith(alert.newValue, 60_000);
    const address = await senderAddress();
    await waitFor('the sender to be marking the Alert sent', async () =>
      Number((await sql(`select count(*) from pg_stat_activity
        where client_addr = '${address}' and wait_event = 'PgSleep'`))[0]) > 0, 8000);
    await composeOk(['kill', SENDER], { files: withShop() });
    assert.equal((await inspect(SENDER)).State.Status, 'exited');
  });
  // Dropping the slow trigger waited until the database gave up the killed sender's transaction.
  const [unsent] = await alertsOf(alert.watchId);
  assert.equal(unsent.sent_at, null, 'marked sent although the sender was killed before committing');
  assert.equal(unsent.attempts, 0, 'the crash was counted as an attempt');
  assert.equal(unsent.set_aside_at, null);
  assert.equal((await messages()).length, 1);

  await createSender({ [INTERVAL]: 1 });
  await waitForSent(alert.watchId, 60_000);
  await sleep(4000);
  const received = await messages();
  assert.equal(received.length, 2, 'not the one accepted duplicate');
  const parts = ({ to, subject, html, text }) => ({ to, subject, html, text });
  assert.deepEqual(parts(received[1]), parts(received[0]));
  assert.ok(received[0].text.includes(alert.newValue));
});

const INVALID = {
  [PAUSED]: [['empty', ''], ['yes', 'yes'], ['1', '1'], ['in capitals', 'TRUE']],
  [DELAYS]: [
    ['empty', ''],
    ['three numbers', '60,600,3600'],
    ['five numbers', '60,600,3600,21600,86400'],
    ['above 86400', '60,600,3600,86401'],
    ['negative', '-1,600,3600,21600'],
    ['not whole', '1.5,600,3600,21600'],
    ['not a number', '60,ten,3600,21600'],
    ['with an empty place', '60,,3600,21600'],
    ['not separated by commas', '60;600;3600;21600'],
  ],
};

for (const [name, values] of Object.entries(INVALID)) {
  for (const [what, value] of values) {
    test(`[R13] the sender refuses to start when ${name} is ${what}`, async () => {
      await reset();
      const alert = await insertAlert();
      try {
        await assertRefused(alert, { [name]: value }, name);
      } finally {
        await stopSender();
      }
    });
  }
}

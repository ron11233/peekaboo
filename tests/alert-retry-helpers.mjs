// Shared helpers for the tests of retries and pausing (ticket #16).
//
// What the tests expect of the `alerts` table, besides the columns of ticket #15:
//   attempts         how many sends of this Alert have failed, 0 at first
//   next_attempt_at  after a failed send, when the Alert is due again
//   set_aside_at     when it was set aside, otherwise null
//   last_error       the error of the last failed send, otherwise null
import assert from 'node:assert/strict';
import { INTERVAL, SENDER, alertsOf, createSender, messages } from './alert-helpers.mjs';
import { inspect, logs, sql, waitFor } from './helpers.mjs';

export const DELAYS = 'ALERT_RETRY_DELAYS_SECONDS';
export const PAUSED = 'ALERT_SENDING_PAUSED';
// Waits so long that a failed Alert is not due again during a test.
export const LONG_WAITS = '3600,3600,3600,3600';

// Settings from the developer's shell must not change what the tests see.
for (const name of [DELAYS, PAUSED]) delete process.env[name];

// The one Alert of a Watch.
export async function alertOf(watchId) {
  const alerts = await alertsOf(watchId);
  assert.equal(alerts.length, 1, `the Watch ${watchId} does not have its one Alert`);
  return alerts[0];
}

export const waitForAttempts = (watchId, attempts, timeout = 30_000) =>
  waitFor(`${attempts} failed attempt(s) of the Alert of ${watchId}`, async () => {
    const alert = await alertOf(watchId);
    assert.ok('attempts' in alert, 'the alerts table has no "attempts" column');
    assert.ok(alert.attempts <= attempts, `${alert.attempts} attempts are counted, more than ${attempts}`);
    return alert.attempts === attempts ? alert : false;
  }, timeout);

// How many seconds from now, by the database's clock, the Alert is due again.
export async function secondsUntilDue(alertId) {
  const [seconds] = await sql(
    `select extract(epoch from next_attempt_at - clock_timestamp()) from alerts where id = '${alertId}'`);
  assert.ok(seconds, 'the Alert has no next attempt time');
  return Number(seconds);
}

// Ends the wait of an Alert, as if its time had passed.
export const makeDue = (alertId) =>
  sql(`update alerts set next_attempt_at = now() - interval '1 second' where id = '${alertId}'`);

// Wakes the sender as a new Alert does.
export const notify = () => sql(`select pg_notify('alerts', '')`);

// The lines of the sender's log that name both the Alert and its Watch and speak of setting aside.
export const setAsideLines = async ({ alertId, watchId }) =>
  (await logs(SENDER)).split('\n').filter((line) =>
    line.includes(alertId) && line.includes(watchId) && /aside/i.test(line));

export const assertRunning = async () => {
  const { State } = await inspect(SENDER);
  assert.equal(State.Status, 'running', `the Alert sender is not running:\n${(await logs(SENDER)).slice(-2000)}`);
};

// Waits until the sender says that it is paused. Fails at once if it sends or stops instead.
export const waitForPaused = () =>
  waitFor('the sender to log that it is paused', async () => {
    assert.equal((await messages()).length, 0, 'a paused sender sent an email');
    await assertRunning();
    return /paused/i.test(await logs(SENDER));
  }, 60_000);

// The sender must stop with an error that names the setting, and send nothing.
export async function assertRefused(alert, settings, name) {
  await createSender({ [INTERVAL]: 1, ...settings });
  await waitFor('the Alert sender to exit with an error', async () => {
    assert.equal((await messages()).length, 0, 'the sender started and sent');
    const { State } = await inspect(SENDER);
    return State.Status === 'exited' && State.ExitCode !== 0;
  }, 60_000);
  const output = await logs(SENDER);
  assert.ok(output.includes(name), `the reason does not name ${name}:\n${output.slice(-1500)}`);
  assert.equal((await alertOf(alert.watchId)).sent_at, null);
}

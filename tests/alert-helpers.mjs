// Shared helpers for the Alert tests (ticket #15): the fake inbox, the Alert sender stopped and
// recreated, and Alerts put into the database with SQL.
//
// What the tests expect of the fake inbox, at http://127.0.0.1:8025:
//   POST /messages    {"to","subject","html","text"}: what the Alert sender calls
//   GET /messages     the accepted messages as a list of those, oldest first
//   DELETE /messages  forgets them
//   PUT /behaviour    {"mode":"ok"|"fail"|"hang","to"?}: refuse, or never answer, messages (all of
//                     them, or only those to one address). Such messages are not listed.
//   GET /             a page that shows the messages
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { signIn } from './auth-helpers.mjs';
import { PLAIN_POLL_LEFTOVER, startFirstCheckStack, withShop } from './first-check-helpers.mjs';
import {
  composeArgs, composeOk, inspect, logs, run, sleep, sql, trySql, waitFor, withSettings,
} from './helpers.mjs';
import { idOf, insertWatch, plainQueueUrl, resetState } from './scheduler-helpers.mjs';

export const SENDER = 'alert-sender';
export const INBOX_SERVICE = 'fake-inbox';
export const INBOX = 'http://127.0.0.1:8025';
export const INTERVAL = 'ALERT_BACKUP_INTERVAL_SECONDS';
export const DESTINATION = 'FAKE_INBOX_URL';
// A backup interval so long that only a notification, a start or a reconnect can wake the sender.
export const NEVER = 3600;

// Settings from the developer's shell must not change what the tests see.
for (const name of [INTERVAL, DESTINATION, 'SECOND_LOOK_DELAY_SECONDS', 'ALERT_SENDING_PAUSED']) delete process.env[name];

// The fake inbox -----------------------------------------------------------------------------------

export async function inbox(route, { method = 'GET', body } = {}) {
  const response = await fetch(`${INBOX}${route}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `the fake inbox answered ${response.status} to ${method} ${route}: ${text.slice(0, 300)}`);
  return text;
}

export const messages = async () => JSON.parse(await inbox('/messages'));
export const clearInbox = () => inbox('/messages', { method: 'DELETE' });
export const setInbox = (mode, to) => inbox('/behaviour', { method: 'PUT', body: { mode, ...(to ? { to } : {}) } });
export const messagesTo = async (email) => (await messages()).filter((message) => message.to === email);
// How many messages show this value in their plain-text copy.
export const countOf = async (value) => (await messages()).filter((message) => message.text.includes(value)).length;

// Waits for the message that shows this value, and returns it.
export const messageWith = (value, timeout = 30_000) =>
  waitFor(`an email with ${value.slice(0, 80)}`, async () =>
    (await messages()).find((message) => message.text.includes(value)), timeout);

export const waitForInbox = () =>
  waitFor('the fake inbox to answer', async () => {
    try {
      await messages();
      return true;
    } catch {
      return false;
    }
  }, 30_000);

// The stack --------------------------------------------------------------------------------------

// The stack of the first Check tests, started once: starting it again would wipe the database.
let started;
export const startedStack = () => (started ??= startFirstCheckStack());

// The same with the scheduler and the check worker stopped.
let quiet;
export const quietStack = () =>
  (quiet ??= (async () => {
    await startedStack();
    await composeOk(['stop', 'scheduler', 'check-worker'], { files: withShop() });
    await sleep(PLAIN_POLL_LEFTOVER);
  })());

export const stopSender = () => composeOk(['stop', SENDER], { files: withShop() });

// No sender running, no Watches (and so no Changes or Alerts), and an empty inbox that accepts all.
export async function reset() {
  await quietStack();
  await stopSender();
  await resetState();
  await setInbox('ok');
  await clearInbox();
}

// Recreates the Alert sender with these settings (null removes one). Does not wait for it.
export async function createSender(settings = {}, { scale = 1 } = {}) {
  const up = (files) =>
    composeOk(['up', '-d', '--no-deps', '--force-recreate', '--scale', `${SENDER}=${scale}`, SENDER], {
      files: withShop(files),
    });
  // The older tests expect a failed Alert to be tried again within seconds, so the waits between
  // attempts (ticket #16) are zero unless a test sets its own, or removes the setting with `null`.
  await withSettings(SENDER, { ALERT_RETRY_DELAYS_SECONDS: '0,0,0,0', ...settings }, up);
}

// A sender that has proved to be up, by sending an Alert that was waiting when it started.
export async function startSender(settings = { [INTERVAL]: NEVER }) {
  const probe = await insertAlert({ newValue: `probe-${randomUUID()}` });
  await createSender(settings);
  await waitFor('the sender to send the waiting Alert', async () => {
    const { State } = await inspect(SENDER);
    assert.notEqual(State.Status, 'exited', `the Alert sender stopped:\n${(await logs(SENDER)).slice(-2000)}`);
    return (await countOf(probe.newValue)) > 0;
  }, 60_000);
  await sleep(1000);
  await sql(`delete from watches where ${idOf(probe.watchId)}`);
  await clearInbox();
}

// The database address of the sender container.
export async function senderAddress() {
  const { NetworkSettings } = await inspect(SENDER);
  const address = Object.values(NetworkSettings.Networks)[0]?.IPAddress;
  assert.match(address ?? '', /^[0-9.]+$/, 'the Alert sender has no network address');
  return address;
}

// Waits until the sender has an open transaction that waits for something outside the database.
// Reading this takes no lock.
export async function waitForOpenSend(timeout = 30_000) {
  const address = await senderAddress();
  await waitFor('the sender to be in the middle of a send', async () =>
    Number((await sql(`select count(*) from pg_stat_activity
      where client_addr = '${address}' and state = 'idle in transaction'`))[0]) > 0, timeout);
}

// Words that tell a failed send apart from a line about an attempt, in any wording.
const FAILURE = /fail|error|refus|timeout|timed out|abort|could not|cannot|unable|not sent|ECONN|ENOTFOUND|EAI_AGAIN/i;

// Whether one line of the sender's log names the Alert or its Watch and says that something failed.
export const failureLogged = async ({ alertId, watchId }) =>
  (await logs(SENDER)).split('\n').some((line) =>
    (line.includes(alertId) || line.includes(watchId)) && FAILURE.test(line));

// Alerts -------------------------------------------------------------------------------------------

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

export const ownedBy = (session, watchId) =>
  sql(`update watches set user_id = ${literal(session.userId)} where ${idOf(watchId)}`);

export const alertsOf = async (watchId) =>
  (await sql(`select row_to_json(a) from alerts a where watch_id = ${literal(watchId)} order by created_at`))
    .map((row) => JSON.parse(row));

export const changeIdsOf = (watchId) =>
  sql(`select id from changes where watch_id = ${literal(watchId)} order by created_at`);

export async function insertChange(watchId, oldValue = 'old value', newValue = 'new value') {
  const [id] = await sql(`with i as (insert into changes (watch_id, old_value, new_value)
    values (${literal(watchId)}, ${literal(oldValue)}, ${literal(newValue)}) returning id) select id from i`);
  return id;
}

// A Watch with a Change and its unsent Alert, saved without any notification. `createdAt` is an SQL
// expression.
export async function insertAlert({
  session, address = 'http://fake-shop:8080/none', oldValue = 'old value', newValue = `new-${randomUUID()}`,
  createdAt = 'now()',
} = {}) {
  const watchId = await insertWatch({ address, baseline: newValue });
  if (session) await ownedBy(session, watchId);
  const changeId = await insertChange(watchId, oldValue, newValue);
  const [alertId] = await sql(`with i as (insert into alerts (watch_id, type, change_id, created_at)
    values (${literal(watchId)}, 'change', ${literal(changeId)}, ${createdAt}) returning id) select id from i`);
  return { watchId, changeId, alertId, oldValue, newValue, address };
}

// The same for a new User, whose email address is returned too.
export async function insertAlertFor(options = {}) {
  const session = await signIn();
  return { ...(await insertAlert({ ...options, session })), session, email: session.account.email };
}

export const waitForSent = (watchId, timeout = 30_000) =>
  waitFor(`the Alert of ${watchId} to be marked sent`, async () => {
    const [alert] = await alertsOf(watchId);
    return alert?.sent_at ? alert : false;
  }, timeout);

export async function assertUnsent(watchId, message = 'the Alert is not waiting unsent') {
  const alerts = await alertsOf(watchId);
  assert.equal(alerts.length, 1, message);
  assert.equal(alerts[0].sent_at, null, message);
}

// Whether another transaction could lock this Alert now.
export const isLockable = async (alertId) =>
  (await sql(`select id from alerts where id = ${literal(alertId)} for update skip locked`)).length === 1;

// A transaction that locks one Alert for `seconds`. Resolves once the lock is held.
export async function lockAlert(alertId, seconds) {
  const marker = `pg_sleep(${seconds})`;
  const statement = `begin; select 1 from alerts where id = ${literal(alertId)} for update; select ${marker}; commit;`;
  const finished = run('docker', composeArgs([
    'exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"', 'sh', statement,
  ]), { timeout: 120_000 });
  await waitFor('the lock to be held', async () =>
    Number((await sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${marker}%' and pid <> pg_backend_pid()`))[0]) > 0, 30_000);
  return { finished };
}

// Runs `body` while every update of an Alert takes `seconds`, so that marking it sent is slow.
export async function withSlowAlertUpdates(seconds, body) {
  await sql(`create function zz_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(${seconds}); return new; end $$;
    create trigger zz_slow before update on alerts for each row execute function zz_slow()`);
  try {
    return await body();
  } finally {
    await trySql('drop trigger if exists zz_slow on alerts; drop function if exists zz_slow()');
  }
}

// The plain-check queue ----------------------------------------------------------------------------

const sqs = new SQSClient({
  endpoint: 'http://127.0.0.1:4566',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  useQueueUrlAsEndpoint: false,
});
export const closePurgeClient = () => sqs.destroy();
// Also drops jobs that failed and would come back later.
export const purgePlainQueue = async () =>
  sqs.send(new PurgeQueueCommand({ QueueUrl: await plainQueueUrl() }), { abortSignal: AbortSignal.timeout(20_000) });

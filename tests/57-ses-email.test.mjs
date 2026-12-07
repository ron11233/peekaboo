// Sending Alerts through Amazon SES (ticket #30), tested against LocalStack's SES. Alerts are saved
// with SQL; the sender is woken by its start, its backup timer or a notification.
//
// R1  with EMAIL_SENDER=ses a Change Alert produces exactly one email in SES, with the User as To, the
//     From of SES_FROM_ADDRESS, and the subject, HTML and text of the email
// R2  a Broken Alert also goes out through SES
// R3  with EMAIL_SENDER=fake-inbox, as with it unset, Alerts reach the fake inbox and not SES
// R4  both emails end with a footer in both copies, which names the host and holds no link
// R5  an SES error (a rejection or an unreachable endpoint) counts one attempt, records its error and
//     follows the retry waits
// R6  an SES call with no answer is given up after about 5 s and counts one attempt; the AWS SDK does
//     not retry by itself
// R7  pausing holds SES sends too
// R8  the sender refuses to start on a bad EMAIL_SENDER, on `ses` with a missing or bad
//     SES_FROM_ADDRESS or AWS_REGION, and on a bad SES_ENDPOINT; the error names the setting, never
//     the value
// R9  with `ses`, FAKE_INBOX_URL is not needed, and NODE_ENV=production is allowed
// R10 at startup the sender logs which sender it uses, and the region of SES
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { load } from 'cheerio';
import {
  INTERVAL, NEVER, SENDER, assertUnsent, closePurgeClient, createSender, insertAlertFor, messageWith, messages,
  ownedBy, reset, stopSender, waitForOpenSend, waitForSent,
} from './alert-helpers.mjs';
import {
  DELAYS, LONG_WAITS, PAUSED, alertOf, makeDue, notify, secondsUntilDue, waitForAttempts, waitForPaused,
} from './alert-retry-helpers.mjs';
import { signIn } from './auth-helpers.mjs';
import { closeQueueClient } from './first-check-helpers.mjs';
import { cleanup, inspect, logs, sleep, sql, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient, idOf, insertWatch } from './scheduler-helpers.mjs';
import {
  FAIL_PORT, FROM, HANG_PORT, REGION, SES_SETTINGS, clearHits, clearSes, endpointAddress, hitsOn, sesCountOf,
  sesMessageWith, sesMessages, startBadEndpoints, startSesSender,
} from './ses-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const ADDRESS = 'http://fake-shop:8080/none';
const FOOTER = 'You get this email because you created a Watch on fake-shop. '
  + 'To stop these emails, delete the Watch in the Peekaboo extension.';

// No sender, no Watches, and both inboxes empty.
async function resetAll() {
  await reset();
  await clearSes();
}

// A Broken Watch of a new User with its unsent Alert, saved without any notification.
async function insertBroken(value) {
  const session = await signIn();
  const watchId = await insertWatch({ status: 'broken', address: ADDRESS, baseline: value, due: null });
  await ownedBy(session, watchId);
  await sql(`update watches set failure_count = 5, failure_reason = 'page_gone' where ${idOf(watchId)}`);
  const [alertId] = await sql(`with i as (insert into alerts (watch_id, type) values ('${watchId}', 'broken')
    returning id) select id from i`);
  return { watchId, alertId, value, email: session.account.email };
}

const collapse = (text) => text.replace(/\s+/g, ' ').trim();
function visibleText(document) {
  const page = load(document);
  page('head, script, style').remove();
  return collapse(page.root().text());
}
const linksOf = (document) => load(document)('[href]').toArray().map((element) => element.attribs.href);

// The footer is in both copies, and the only links of the HTML copy go to the page.
function assertFooter(message) {
  assert.ok(visibleText(message.html).includes(FOOTER), `the HTML copy has no footer: ${visibleText(message.html)}`);
  assert.ok(collapse(message.text).includes(FOOTER), `the text copy has no footer: ${message.text}`);
  const links = linksOf(message.html);
  assert.ok(links.length >= 1, 'the HTML copy has no page link');
  for (const link of links) assert.ok([ADDRESS, new URL(ADDRESS).href].includes(link), `a link goes to ${link}`);
}

// The SES emails that show this value.
const sesEmailsWith = async (value) => (await sesMessages()).filter((message) => message.text.includes(value));

// Sending ------------------------------------------------------------------------------------------

test('[R1][R4][R10] a Change Alert goes out through SES once, with its recipient, From, subject, HTML and text', async () => {
  await resetAll();
  await startSesSender({ [INTERVAL]: 1 });
  const alert = await insertAlertFor({ oldValue: 'old <b>price</b> 10', address: ADDRESS });
  const message = await sesMessageWith(alert.newValue);
  await waitForSent(alert.watchId);
  await sleep(3000);
  assert.equal((await sesEmailsWith(alert.newValue)).length, 1, 'not exactly one email');
  assert.deepEqual(await messages(), [], 'the fake inbox got an email too');

  assert.deepEqual(message.to, [alert.email]);
  assert.equal(message.from, FROM);
  assert.equal(message.subject, 'Peekaboo: a change on fake-shop');
  const html = visibleText(message.html);
  for (const value of ['old <b>price</b> 10', alert.newValue, ADDRESS]) {
    assert.ok(html.includes(value), `the HTML copy does not show ${value}`);
    assert.ok(message.text.includes(value), `the text copy does not show ${value}`);
  }
  assert.ok(!message.html.includes('<b>price</b>'), 'page text is not escaped in the HTML copy');
  assertFooter(message);

  const output = await logs(SENDER);
  assert.match(output, /\bses\b/i, `the log does not say that SES is used:\n${output.slice(-1500)}`);
  assert.ok(output.includes(REGION), `the log does not name the region:\n${output.slice(-1500)}`);
});

test('[R2][R4][R9] a Broken Alert goes out through SES, with NODE_ENV=production and no fake inbox', async () => {
  await resetAll();
  await startSesSender({ [INTERVAL]: 1, NODE_ENV: 'production' });
  const broken = await insertBroken(`last-${Date.now()}`);
  const message = await sesMessageWith(broken.value);
  await waitForSent(broken.watchId);
  assert.deepEqual(message.to, [broken.email]);
  assert.equal(message.from, FROM);
  assert.equal(message.subject, 'Peekaboo: a Watch on fake-shop has stopped');
  assert.ok(collapse(message.text).includes('5 times in a row'), message.text);
  assert.ok(visibleText(message.html).includes('5 times in a row'), message.html);
  assertFooter(message);
  assert.deepEqual(await messages(), []);
  assert.equal((await inspect(SENDER)).State.Status, 'running');
});

test('[R3][R4][R10] with EMAIL_SENDER=fake-inbox Alerts reach the fake inbox, with the footer, and not SES', async () => {
  await resetAll();
  await createSender({ [INTERVAL]: 1, EMAIL_SENDER: 'fake-inbox' });
  const change = await insertAlertFor({ address: ADDRESS });
  const broken = await insertBroken(`last-${Date.now()}`);
  assertFooter(await messageWith(change.newValue, 60_000));
  assertFooter(await messageWith(broken.value, 30_000));
  await waitForSent(change.watchId);
  await waitForSent(broken.watchId);
  assert.deepEqual(await sesMessages(), [], 'SES got an email');
  assert.match(await logs(SENDER), /fake.inbox/i, 'the log does not say that the fake inbox is used');
});

// Failures ------------------------------------------------------------------------------------------

test('[R5] an SES rejection counts one attempt, records its error, waits, and is sent once accepted', async () => {
  await resetAll();
  const alert = await insertAlertFor();
  // LocalStack, like SES, rejects a From address that is not verified.
  await createSender({ ...SES_SETTINGS, [INTERVAL]: 1, [DELAYS]: LONG_WAITS, SES_FROM_ADDRESS: 'alerts@unverified.test' });
  const failed = await waitForAttempts(alert.watchId, 1, 60_000);
  assert.equal(failed.sent_at, null);
  assert.equal(failed.set_aside_at, null);
  assert.match(failed.last_error ?? '', /not verified|rejected/i, 'the error of SES is not recorded');
  const left = await secondsUntilDue(failed.id);
  assert.ok(left > 3570 && left <= 3601, `due again in ${left} s, not in 1 hour`);
  await sleep(3000);
  assert.equal((await alertOf(alert.watchId)).attempts, 1, 'tried again before its wait ended');
  assert.equal(await sesCountOf(alert.newValue), 0);

  await createSender({ ...SES_SETTINGS, [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS });
  await makeDue(failed.id);
  await notify();
  await sesMessageWith(alert.newValue);
  const sent = await waitForSent(alert.watchId);
  assert.equal(sent.attempts, 1);
  await sleep(3000);
  assert.equal(await sesCountOf(alert.newValue), 1);
});

test('[R5] an unreachable SES endpoint counts one attempt and records its error', async () => {
  await resetAll();
  const alert = await insertAlertFor();
  // Nothing listens on this port.
  await createSender({ ...SES_SETTINGS, [INTERVAL]: 1, [DELAYS]: LONG_WAITS, SES_ENDPOINT: 'http://localstack:9' });
  const failed = await waitForAttempts(alert.watchId, 1, 60_000);
  assert.ok(failed.last_error, 'the error is not recorded');
  assert.equal(failed.sent_at, null);
  const left = await secondsUntilDue(failed.id);
  assert.ok(left > 3570 && left <= 3601, `due again in ${left} s, not in 1 hour`);
  await sleep(3000);
  assert.equal((await alertOf(alert.watchId)).attempts, 1);
  assert.equal((await inspect(SENDER)).State.Status, 'running');
});

test('[R6] an SES call with no answer is given up after about 5 s, counts one attempt, and is made once', async () => {
  await resetAll();
  await startBadEndpoints();
  await clearHits();
  const alert = await insertAlertFor();
  await createSender({ ...SES_SETTINGS, [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS, SES_ENDPOINT: endpointAddress(HANG_PORT) });
  await waitForOpenSend(60_000);
  const seen = Date.now();
  const failed = await waitForAttempts(alert.watchId, 1, 20_000);
  const waited = Date.now() - seen;
  assert.ok(waited >= 2500 && waited <= 11_000, `given up after ${waited} ms, not after about 5 s`);
  assert.equal(failed.sent_at, null);
  assert.match(failed.last_error ?? '', /time|abort/i, 'the recorded error does not say that no answer came');
  await sleep(3000);
  assert.equal(await hitsOn(HANG_PORT), 1, 'the call was made more than once');
  assert.equal((await alertOf(alert.watchId)).attempts, 1);
});

test('[R6] an SES error that the AWS SDK would retry is sent once per attempt', async () => {
  await resetAll();
  await startBadEndpoints();
  await clearHits();
  const alert = await insertAlertFor();
  await createSender({ ...SES_SETTINGS, [INTERVAL]: NEVER, [DELAYS]: LONG_WAITS, SES_ENDPOINT: endpointAddress(FAIL_PORT) });
  const failed = await waitForAttempts(alert.watchId, 1, 60_000);
  assert.ok(failed.last_error, 'the error is not recorded');
  await sleep(5000);
  assert.equal(await hitsOn(FAIL_PORT), 1, 'the AWS SDK retried the call by itself');
  assert.equal((await alertOf(alert.watchId)).attempts, 1);
});

// Pause and settings --------------------------------------------------------------------------------

test('[R7] a paused sender holds SES sends, and sends them once unpaused', async () => {
  await resetAll();
  const alert = await insertAlertFor();
  await createSender({ ...SES_SETTINGS, [PAUSED]: 'true', [INTERVAL]: 1 });
  await waitForPaused();
  await sleep(4000);
  assert.deepEqual(await sesMessages(), [], 'a paused sender sent through SES');
  await assertUnsent(alert.watchId);

  await createSender({ ...SES_SETTINGS, [PAUSED]: 'false', [INTERVAL]: 1 });
  await sesMessageWith(alert.newValue, 60_000);
  await waitForSent(alert.watchId);
});

// The sender must exit with an error that names the setting and not its value, and send nothing.
async function assertRefused(settings, name, value) {
  await resetAll();
  const alert = await insertAlertFor();
  try {
    await createSender({ ...SES_SETTINGS, [INTERVAL]: 1, ...settings });
    await waitFor('the Alert sender to exit with an error', async () => {
      assert.equal((await sesMessages()).length + (await messages()).length, 0, 'the sender started and sent');
      const { State } = await inspect(SENDER);
      return State.Status === 'exited' && State.ExitCode !== 0;
    }, 60_000);
    const output = await logs(SENDER);
    assert.ok(output.includes(name), `the reason does not name ${name}:\n${output.slice(-1500)}`);
    if (value) assert.ok(!output.includes(value), `the log shows the value of ${name}`);
    await assertUnsent(alert.watchId);
  } finally {
    await stopSender();
  }
}

for (const [name, value] of [
  ['EMAIL_SENDER', 'smtp-zz1'],
  ['SES_FROM_ADDRESS', null],
  ['SES_FROM_ADDRESS', 'no-at-sign-zz2'],
  ['AWS_REGION', null],
  ['AWS_REGION', 'zz-region-x'],
  ['SES_ENDPOINT', 'ftp://zz3.test'],
]) {
  test(`[R8] the sender refuses to start when ${name} is ${value === null ? 'missing' : 'wrong'}`, async () => {
    await assertRefused({ [name]: value }, name, value);
  });
}

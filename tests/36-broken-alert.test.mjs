// The Alert of a Broken Watch: its email, how it is sent, and what the database holds (ticket #17).
// Most tests save a Broken Watch and its Alert with SQL; two go through the check worker.
//
// R17 the email says that the page could not be checked 5 times in a row and checking has stopped,
//     gives the reason, the last value and the page link, and says to create a new Watch; it goes to
//     the User of the Watch, with the subject "Peekaboo: a Watch on <host name> has stopped"
// R18 each reason has its own wording
// R19 page text and the address are escaped, and only http and https addresses are links
// R20 the sender is notified by the save, sends it with the same retries and pause switch, and still
//     sends Change Alerts as before
// R21 the migration gives existing Watches a count of 0 and keeps existing Alerts; an Alert of type
//     "broken" has no Change, and a Watch has at most one
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { load } from 'cheerio';
import {
  INTERVAL, NEVER, alertsOf, clearInbox, closePurgeClient, createSender, insertAlert, insertAlertFor, insertChange,
  messageWith, messages, ownedBy, reset, setInbox, startSender, stopSender, waitForSent,
} from './alert-helpers.mjs';
import { DELAYS, LONG_WAITS, PAUSED, alertOf, makeDue, notify, waitForAttempts, waitForPaused } from './alert-retry-helpers.mjs';
import { signIn } from './auth-helpers.mjs';
import {
  REASONS, brokenPageWatch, fail, freshWorker, setFailureCount,
} from './failure-helpers.mjs';
import { closeQueueClient, watchRow, withShop } from './first-check-helpers.mjs';
import { cleanup, composeOk, sleep, sql, trySql } from './helpers.mjs';
import { closeSchedulerQueueClient, idOf, insertWatch } from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const WORDING = {
  page_gone: 'the page no longer exists',
  blocked: 'the site refused our request',
  unreachable: 'the page could not be reached',
  element_not_found: 'the element you picked was not found; the item may be sold out, or the page redesigned',
  value_too_long: 'the text of the element is now too long to watch',
};

const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

// A Broken Watch of a new User with its unsent Alert, saved without any notification.
let counter = 0;
async function insertBroken({
  reason = 'page_gone', address = 'http://fake-shop:8080/none', value = `last-${(counter += 1)}-${Date.now()}`,
} = {}) {
  const session = await signIn();
  const watchId = await insertWatch({ status: 'broken', address, baseline: value, due: null });
  await ownedBy(session, watchId);
  await sql(`update watches set failure_reason = '${reason}' where ${idOf(watchId)}`);
  const [alertId] = await sql(`with i as (insert into alerts (watch_id, type) values ('${watchId}', 'broken')
    returning id) select id from i`);
  return { watchId, alertId, value, address, email: session.account.email };
}

const collapse = (text) => text.replace(/\s+/g, ' ');
// The text a reader of the HTML copy sees.
function visibleText(document) {
  const page = load(document);
  page('head, script, style').remove();
  return page.root().text();
}
const tagsOf = (document) => load(document)('*').toArray().map((element) => element.name);
const attributesOf = (document) => load(document)('*').toArray().flatMap((element) => Object.keys(element.attribs));
const linksOf = (document) => load(document)('[href]').toArray().map((element) => element.attribs.href);
// Both copies, as a reader sees them, in lower case with single spaces.
const copiesOf = (message) => [visibleText(message.html), message.text].map((copy) => collapse(copy).toLowerCase());

async function sending() {
  await reset();
  await startSender({ [INTERVAL]: 1 });
}

function assertSays(message, reason) {
  for (const copy of copiesOf(message)) {
    assert.ok(copy.includes('5 times in a row'), `not "5 times in a row": ${copy}`);
    assert.match(copy, /stopped/, 'it does not say that checking has stopped');
    assert.ok(copy.includes('create a new watch'), `no advice to create a new Watch: ${copy}`);
    assert.ok(copy.includes(WORDING[reason]), `the reason ${reason} is missing: ${copy}`);
    for (const other of REASONS.filter((one) => one !== reason)) {
      assert.ok(!copy.includes(WORDING[other]), `the email of ${reason} also gives ${other}`);
    }
  }
}

test('[R17] the email of a Broken Watch has the reason, the last value, the page link and the advice, for its own User', async () => {
  await sending();
  const address = 'https://shop.example.com:8443/item/42?colour=red&size=9';
  const alert = await insertBroken({ reason: 'element_not_found', address, value: 'Only 3 left at 19.99 EUR' });
  const message = await messageWith(alert.value, 20_000);
  assert.equal(message.to, alert.email);
  assert.equal(message.subject, 'Peekaboo: a Watch on shop.example.com has stopped');
  assertSays(message, 'element_not_found');
  assert.ok(tagsOf(message.html).length > 3, 'the HTML copy has no markup');
  assert.ok(visibleText(message.html).includes(alert.value), 'the HTML copy has no last value');
  const forms = [address, new URL(address).href];
  assert.ok(linksOf(message.html).length >= 1, 'the HTML copy has no link');
  for (const link of linksOf(message.html)) assert.ok(forms.includes(link), `a link goes elsewhere: ${link}`);
  assert.ok(forms.some((form) => message.text.includes(form)), 'the plain-text copy has no page link');
  await waitForSent(alert.watchId);
  await sleep(3000);
  assert.equal((await messages()).length, 1);
});

test('[R18] each of the five reasons has its own wording', async () => {
  await sending();
  const alerts = [];
  for (const reason of REASONS) alerts.push({ reason, ...(await insertBroken({ reason })) });
  for (const alert of alerts) {
    const message = await messageWith(alert.value, 30_000);
    assert.equal(message.to, alert.email);
    assert.equal(message.subject, 'Peekaboo: a Watch on fake-shop has stopped');
    assertSays(message, alert.reason);
  }
});

test('[R19] page text and the page address containing HTML appear as text, add no element or link and stay out of the subject', async () => {
  await sending();
  const emailOf = async (options) => {
    const alert = await insertBroken(options);
    return messageWith(alert.value, 20_000);
  };
  const plain = await emailOf({ value: 'plain value', address: 'http://fake-shop:8080/plain' });
  const value = `"><img src=x onerror=alert(1)> </p></div></body> <a href="http://evil.example/">zz-click</a> 'q' & 5 < 6`;
  const address = `http://fake-shop:8080/p?q="><script>alert(1)</script>&x=<b>'</b>`;
  const message = await emailOf({ value, address });
  assert.deepEqual(tagsOf(message.html), tagsOf(plain.html), 'page text changed the markup');
  assert.deepEqual(attributesOf(message.html), attributesOf(plain.html), 'page text added attributes');
  assert.ok(visibleText(message.html).includes(value), `the value is not shown as written: ${message.html.slice(0, 1500)}`);
  assert.ok(message.text.includes(value), 'the text copy changed the value');
  assert.equal(linksOf(message.html).length, linksOf(plain.html).length);
  for (const link of linksOf(message.html)) assert.ok([address, new URL(address).href].includes(link), `a link goes to ${link}`);
  assert.equal(message.subject, 'Peekaboo: a Watch on fake-shop has stopped');
});

test('[R19] an address that is not http or https is shown as text and is no link', async () => {
  await sending();
  const address = 'javascript:alert(document.cookie)';
  const alert = await insertBroken({ address });
  const message = await messageWith(alert.value, 20_000);
  assert.deepEqual(linksOf(message.html), []);
  assert.ok(visibleText(message.html).includes(address));
  assert.ok(message.text.includes(address));
});

test('[R20][R17] the 5th Failure in the check worker notifies the sender: the email arrives within seconds, once', async () => {
  await freshWorker();
  await reset();
  await startSender({ [INTERVAL]: NEVER });
  const session = await signIn();
  const { id, page } = await brokenPageWatch('blocked', { baseline: 'last seen 42 EUR' });
  await ownedBy(session, id);
  await setFailureCount(id, 4);
  const job = await fail(id, 'blocked');
  const message = await messageWith(page.address, 10_000);
  assert.equal(message.to, session.account.email);
  assert.equal(message.subject, 'Peekaboo: a Watch on fake-shop has stopped');
  assertSays(message, 'blocked');
  assert.ok(message.text.includes('last seen 42 EUR'), 'the last value is missing');
  await waitForSent(id);
  assert.equal((await watchRow(id)).status, 'broken');
  await sleep(2000);
  assert.equal((await messages()).length, 1, `more than one email after execution ${job.executionId}`);
});

test('[R20] a Broken Alert that fails to send is counted and retried like others, while Change Alerts are still sent', async () => {
  await reset();
  const broken = await insertBroken();
  const change = await insertAlertFor({ newValue: 'a changed value' });
  await setInbox('fail', broken.email);
  await createSender({ [INTERVAL]: 1, [DELAYS]: LONG_WAITS });
  const failed = await waitForAttempts(broken.watchId, 1, 60_000);
  assert.equal(failed.sent_at, null);
  assert.match(failed.last_error ?? '', /500/);
  const message = await messageWith('a changed value', 20_000);
  assert.equal(message.to, change.email);
  assert.equal(message.subject, 'Peekaboo: a change on fake-shop');
  assert.ok(message.text.includes('old value'));
  await waitForSent(change.watchId);

  await setInbox('ok');
  await makeDue(broken.alertId);
  await notify();
  assert.equal((await messageWith(broken.value, 20_000)).to, broken.email);
  await waitForSent(broken.watchId);
  assert.equal((await messages()).length, 2);
});

test('[R20] a paused sender holds a Broken Alert, and sends it once unpaused', async () => {
  await reset();
  const broken = await insertBroken();
  await createSender({ [INTERVAL]: 1, [PAUSED]: 'true' });
  await waitForPaused();
  await sleep(3000);
  assert.deepEqual(await messages(), []);
  assert.equal((await alertOf(broken.watchId)).attempts, 0);
  await createSender({ [INTERVAL]: 1 });
  await messageWith(broken.value, 60_000);
  await waitForSent(broken.watchId);
});

test('[R21] a "broken" Alert has no Change, a Watch has at most one, and a "change" Alert still needs a Change', async () => {
  await reset();
  const first = await insertBroken();
  const second = await insertBroken();
  const again = await trySql(`insert into alerts (watch_id, type) values ('${first.watchId}', 'broken')`);
  assert.notEqual(again.code, 0, 'a second Broken Alert for the same Watch was accepted');
  assert.match(again.output, /unique|duplicate/i);
  // Even once the first one has been sent.
  await sql(`update alerts set sent_at = now() where id = '${first.alertId}'`);
  const afterSending = await trySql(`insert into alerts (watch_id, type) values ('${first.watchId}', 'broken')`);
  assert.notEqual(afterSending.code, 0, 'a second Broken Alert was accepted after the first was sent');

  const withoutChange = await trySql(`insert into alerts (watch_id, type) values (${literal(second.watchId)}, 'change')`);
  assert.notEqual(withoutChange.code, 0, 'a "change" Alert with no Change was accepted');
  const bogus = await trySql(`insert into alerts (watch_id, type) values (${literal(second.watchId)}, 'bogus')`);
  assert.notEqual(bogus.code, 0, 'a bogus type was accepted');

  // The Change Alerts of the same Watch are unaffected.
  for (let n = 0; n < 2; n += 1) {
    const changeId = await insertChange(first.watchId);
    await sql(`insert into alerts (watch_id, type, change_id) values ('${first.watchId}', 'change', '${changeId}')`);
  }
  assert.equal((await alertsOf(first.watchId)).length, 3);
  assert.equal((await alertsOf(second.watchId)).length, 1);
  await sql(`delete from watches where ${idOf(first.watchId)}`);
  assert.deepEqual(await alertsOf(first.watchId), []);
});

// Reverts migrations: keep this test last.
test('[R21] the migration gives existing Watches a failure count of 0 and keeps their Alerts, which are still sent', async () => {
  await reset();
  await composeOk(['stop', 'check-worker'], { files: withShop() });
  const hasColumn = async () => (await sql(`select count(*) from information_schema.columns
    where table_name = 'watches' and column_name = 'failure_count'`))[0] === '1';
  const typeorm = (args) => composeOk(['run', '--rm', '--no-deps', 'migrate', ...args], { files: withShop() });
  const revert = () => typeorm(['npx', 'typeorm', 'migration:revert', '-d', 'dist/database/data-source.js']);
  // The job scheduler moved the count from the Watch to its job's executions: reverting that brings the
  // column back, and reverting further removes it again.
  assert.ok(!(await hasColumn()), 'watches still has a failure_count column');
  for (let reverted = 0; reverted < 10 && !(await hasColumn()); reverted += 1) await revert();
  assert.ok(await hasColumn(), 'reverting the job scheduler did not bring the failure_count column back');
  for (let reverted = 0; reverted < 10 && (await hasColumn()); reverted += 1) await revert();
  assert.ok(!(await hasColumn()), 'reverting did not remove the failure_count column');

  const old = await insertAlert();
  await typeorm(['npm', 'run', 'migration:run']);
  assert.equal((await watchRow(old.watchId)).failure_count, 0);
  const [alert] = await alertsOf(old.watchId);
  assert.deepEqual([alert.id, alert.type, alert.change_id, alert.sent_at], [old.alertId, 'change', old.changeId, null]);
  const added = await insertWatch();
  assert.equal((await watchRow(added)).failure_count, 0);

  await clearInbox();
  await createSender({ [INTERVAL]: NEVER });
  await messageWith(old.newValue, 60_000);
  await stopSender();
});

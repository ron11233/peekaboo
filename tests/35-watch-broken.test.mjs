// Failures are retried after longer waits, and the fifth in a row makes the Watch Broken (ticket #17).
// Tests that need earlier Failures either make them or set the attempt of the planned execution with SQL.
//
// R6  after Failures 1 to 4 the Watch is due 15 min, 1 h, 4 h and 12 h after the save, by database
//     time, instead of when the scheduler had set
// R7  CHECK_RETRY_DELAYS_SECONDS sets the four waits, each from 0 to 86400
// R8  the check worker refuses to start on an invalid or empty value
// R9  the 5th Failure in a row makes the Watch Broken: its reason stored, no next due time, values
//     kept, one Alert of type "broken" with no Change
// R10 all of that is saved with the Alert or not at all
// R11 a success in between restarts the count
// R12 the same job twice gives at most one Alert
// R15 a Broken Watch is not checked: the scheduler sends no job and a waiting job is dropped; it
//     cannot be confirmed and can be deleted
// R16 the list and Get Watch show the reason only once the Watch is Broken
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient, ownedBy, purgePlainQueue, quietStack } from './alert-helpers.mjs';
import { assertStatus, request, signIn } from './auth-helpers.mjs';
import {
  DEFAULT_WAITS, RETRIES, assertDueIn, breakPage, brokenPageWatch, changesOf, createCheckWorker, deliver, fail,
  failureCount, farDue, freshJob, freshWorker, requestCount, reasonsOf, secondOf, secondsUntilNextDue,
  setFailureCount, showValue, stopCheckWorker, timeText, valuesOf, watchShowing, workerRefused,
} from './failure-helpers.mjs';
import { closeQueueClient, getWatch, watchRow, watchView } from './first-check-helpers.mjs';
import { cleanup, inspect, logs, sleep, sql, trySql, waitFor } from './helpers.mjs';
import {
  ago, checksOf, clearSchedulerRecord, closeSchedulerQueueClient, dueText, executionFor, idOf, insertWatch, plainQueueCounts, setDue,
  resetState, runSchedulerOk, sendPlainJob, takeJobs, waitForPlainQueueEmpty, watchOfMessage,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

const bearer = (session) => ({ authorization: `Bearer ${session.accessToken}` });

function assertBrokenAlert(alerts, id) {
  assert.equal(alerts.length, 1, `not exactly one Alert: ${JSON.stringify(alerts)}`);
  assert.equal(alerts[0].type, 'broken');
  assert.equal(alerts[0].change_id, null);
  assert.equal(alerts[0].watch_id, id);
}

async function assertBroken(id, reason) {
  const row = await watchRow(id);
  assert.equal(row.status, 'broken');
  assert.equal(row.failure_reason, reason);
  assert.equal(row.failure_count, 5);
  assert.equal(row.next_due_at, null);
  assertBrokenAlert(await alertsOf(id), id);
}

// Retries -------------------------------------------------------------------------------------------

test('[R6][R9] with no setting Failures 1 to 4 wait 15 min, 1 h, 4 h and 12 h, and the 5th makes the Watch Broken with its own reason', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('19.99 EUR', '19.99 EUR');
  const reasons = ['page_gone', 'element_not_found', 'unreachable', 'value_too_long', 'blocked'];
  for (const [index, wait] of DEFAULT_WAITS.entries()) {
    await breakPage(page, reasons[index]);
    await farDue(id);
    await fail(id, reasons[index]);
    const row = await watchRow(id);
    assert.equal(row.failure_count, index + 1);
    assert.equal(row.status, 'active', `Broken after ${index + 1} Failures`);
    assert.equal(row.failure_reason, null, `a reason is stored after ${index + 1} Failures`);
    assert.deepEqual(await alertsOf(id), []);
    await assertDueIn(id, wait, `after Failure ${index + 1}`);
  }
  await breakPage(page, reasons[4]);
  await fail(id, reasons[4]);
  await assertBroken(id, 'blocked');
  const row = await watchRow(id);
  assert.equal(row.baseline, '19.99 EUR');
  assert.equal(row.observed_value, '19.99 EUR');
  assert.deepEqual(await reasonsOf(id), reasons.map((reason) => ['failed', reason]));
  assert.deepEqual(await changesOf(id), []);
});

test('[R6] the wait is counted from the save, not from the due time of the job', async () => {
  await freshWorker();
  const { id } = await brokenPageWatch();
  await farDue(id);
  await deliver(await executionFor(id, `now() - interval '10 minutes'`));
  await assertDueIn(id, 900, 'a job 10 minutes old');
});

test('[R6][R11] the retry replaces the due time the scheduler set, and after a success the scheduler\'s 15 minutes stay', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch('unreachable', { due: ago('5 minutes', 123456) });
  await runSchedulerOk();
  await waitFor('the Failure', async () => (await checksOf(id)).length === 1, 90_000);
  await waitForPlainQueueEmpty();
  // The scheduler had set the due time plus 15 minutes, about 10 minutes from the run.
  await assertDueIn(id, 900, 'after the Failure');

  await showValue(page, 'old');
  await setDue(id, ago('5 minutes', 654321));
  const due = await dueText(id);
  await clearSchedulerRecord();
  await runSchedulerOk();
  await waitFor('the success', async () => (await checksOf(id)).length === 2, 90_000);
  await waitForPlainQueueEmpty();
  assert.equal(await failureCount(id), 0);
  const [onGrid] = await sql(`select next_due_at = '${due}'::timestamptz + interval '15 minutes' from (${watchView(idOf(id))}) v`);
  assert.equal(onGrid, 't', 'the success moved the next due time');
});

test('[R11] a success in between restarts the count: the waits start again and 5 more Failures are needed', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch('blocked');
  await setFailureCount(id, 3);
  await fail(id, 'blocked');
  assert.equal(await failureCount(id), 4);

  await showValue(page, 'old');
  await deliver(await freshJob(id));
  assert.equal(await failureCount(id), 0);

  await breakPage(page, 'blocked');
  await farDue(id);
  await fail(id, 'blocked');
  assert.equal(await failureCount(id), 1);
  await assertDueIn(id, 900, 'the first Failure after a success');
  for (let count = 2; count <= 4; count += 1) await fail(id, 'blocked');
  assert.equal((await watchRow(id)).status, 'active', 'Failures before the success still count');
  assert.deepEqual(await alertsOf(id), []);
  await fail(id, 'blocked');
  await assertBroken(id, 'blocked');
});

test('[R7] CHECK_RETRY_DELAYS_SECONDS sets each of the four waits', async () => {
  await freshWorker({ [RETRIES]: '100,200,300,400' });
  const { id } = await brokenPageWatch();
  for (const [index, wait] of [100, 200, 300, 400].entries()) {
    await farDue(id);
    await fail(id);
    const left = await secondsUntilNextDue(id);
    assert.ok(left > wait - 45 && left <= wait + 1, `after Failure ${index + 1} it is due in ${left} s, not ${wait} s`);
  }
  await fail(id);
  await assertBroken(id, 'element_not_found');
});

test('[R7] waits of 0 and 86400 are accepted: 0 makes the Watch due at once', async () => {
  await freshWorker({ [RETRIES]: '0,86400,0,86400' });
  const { id } = await brokenPageWatch();
  for (const [index, wait] of [0, 86_400, 0, 86_400].entries()) {
    await farDue(id);
    await fail(id);
    await assertDueIn(id, wait, `after Failure ${index + 1}`);
  }
});

const INVALID = [
  ['empty', ''],
  ['three numbers', '900,3600,14400'],
  ['five numbers', '900,3600,14400,43200,43200'],
  ['above 86400', '900,3600,14400,86401'],
  ['negative', '-1,3600,14400,43200'],
  ['not whole', '1.5,3600,14400,43200'],
  ['not a number', '900,ten,14400,43200'],
  ['with an empty place', '900,,14400,43200'],
  ['not separated by commas', '900;3600;14400;43200'],
];

for (const [what, value] of INVALID) {
  test(`[R8] the check worker refuses to start when ${RETRIES} is ${what}, and takes no job`, async () => {
    await quietStack();
    await stopCheckWorker();
    await resetState();
    await purgePlainQueue();
    const { id } = await watchShowing('kept', 'kept');
    try {
      await createCheckWorker({ [RETRIES]: value });
      await waitFor('the check worker to exit with an error', async () => {
        assert.ok(!(await logs('check-worker')).includes('Worker started'), 'the check worker started');
        const { State } = await inspect('check-worker');
        return State.Status === 'exited' && State.ExitCode !== 0;
      }, 60_000);
      const output = await logs('check-worker');
      assert.ok(output.includes(RETRIES), `the reason does not name ${RETRIES}:\n${output.slice(-1500)}`);
      workerRefused();
      await sendPlainJob(await freshJob(id));
      await sleep(3000);
      const { waiting } = await plainQueueCounts();
      assert.equal(waiting, 1, 'a job was taken');
      assert.deepEqual(await checksOf(id), [], 'a job was handled');
    } finally {
      await purgePlainQueue();
    }
  });
}

// Broken ----------------------------------------------------------------------------------------------

test('[R10] when the Broken Alert cannot be saved, nothing is saved and the job stays on the queue', async () => {
  await freshWorker();
  const { id } = await brokenPageWatch('page_gone');
  await setFailureCount(id, 4);
  const job = await freshJob(id);
  const before = await watchRow(id);
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused alert'; end $$;
    create trigger zz_refuse before insert on alerts for each row execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await waitFor('the check worker to hit the refusal', async () => (await logs('check-worker')).includes('zz refused alert'), 20_000);
    const { waiting, inFlight } = await plainQueueCounts();
    assert.equal(waiting + inFlight, 1, 'the failed job was deleted');
    assert.deepEqual(await checksOf(id), [], 'the Check was saved without the Alert');
    assert.deepEqual(await watchRow(id), before, 'the Watch changed without the Alert');
    assert.deepEqual(await alertsOf(id), []);
  } finally {
    await trySql('drop trigger if exists zz_refuse on alerts; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await waitFor('the Check', async () => (await checksOf(id)).length === 1, 30_000);
  await assertBroken(id, 'page_gone');
  // The failed job would only come back after the visibility timeout.
  await purgePlainQueue();
});

test('[R12][R9] the 5th Failure delivered twice, and later jobs, give one Alert and one Check', async () => {
  await freshWorker();
  const { id } = await brokenPageWatch('unreachable');
  await setFailureCount(id, 4);
  const job = await freshJob(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await waitForPlainQueueEmpty(45_000);
  await deliver(await freshJob(id));
  assert.deepEqual(await reasonsOf(id), [['failed', 'unreachable']]);
  await assertBroken(id, 'unreachable');
});

test('[R9] a 5th Failure on a second look makes the Watch Broken too, and keeps its last Change', async () => {
  await freshWorker();
  const session = await signIn();
  const { id, page } = await watchShowing('B', 'A');
  await ownedBy(session, id);
  await deliver(secondOf(await freshJob(id)));
  await breakPage(page, 'element_not_found');
  await setFailureCount(id, 4);
  await deliver(secondOf(await freshJob(id)));
  const row = await watchRow(id);
  assert.equal(row.status, 'broken');
  assert.equal(row.failure_reason, 'element_not_found');
  assert.equal(row.next_due_at, null);
  assert.deepEqual([row.baseline, row.observed_value], ['B', 'B']);
  assert.deepEqual((await alertsOf(id)).map((alert) => alert.type).sort(), ['broken', 'change']);
  const response = await request('GET', '/watches', { headers: bearer(session) });
  assertStatus(response, 200, 'list');
  const [entry] = response.body;
  assert.equal(entry.observedValue, 'B');
  assert.deepEqual([entry.lastChange.oldValue, entry.lastChange.newValue], ['A', 'B']);
});

test('[R16] the list and Get Watch show no reason while the Watch is Active, and the reason once it is Broken', async () => {
  await freshWorker();
  const session = await signIn();
  const { id } = await brokenPageWatch('blocked');
  await ownedBy(session, id);
  const views = async () => {
    const one = await getWatch(session, id);
    assertStatus(one, 200, 'get watch');
    const list = await request('GET', '/watches', { headers: bearer(session) });
    assertStatus(list, 200, 'list');
    assert.equal(list.body.length, 1);
    return [one.body, list.body[0]];
  };
  await fail(id, 'blocked');
  await setFailureCount(id, 3);
  await fail(id, 'blocked');
  assert.equal(await failureCount(id), 4);
  for (const view of await views()) {
    assert.deepEqual([view.status, view.failureReason, view.observedValue], ['active', null, 'old']);
  }
  await fail(id, 'blocked');
  for (const view of await views()) {
    assert.deepEqual([view.status, view.failureReason, view.observedValue], ['broken', 'blocked', 'old']);
  }
});

test('[R15] after the 5th Failure the scheduler sends no job for the Watch, and a waiting job is dropped unread', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch();
  await setFailureCount(id, 4);
  await fail(id);
  await assertBroken(id, 'element_not_found');
  // The page works again: still nothing happens.
  await showValue(page, 'old');
  for (const job of [await freshJob(id), secondOf(await freshJob(id))]) await deliver(job);
  assert.equal(await requestCount(page), 0, 'a Broken Watch was read');
  assert.equal((await checksOf(id)).length, 1);
  await assertBroken(id, 'element_not_found');

  await stopCheckWorker();
  await takeJobs();
  const active = await insertWatch();
  await clearSchedulerRecord();
  await runSchedulerOk();
  assert.deepEqual(await Promise.all((await takeJobs()).map((body) => watchOfMessage(JSON.parse(body)))), [active]);
});

test('[R15] a Watch that became Broken cannot be confirmed, and deleting it erases its Checks and Alert', async () => {
  await freshWorker();
  const session = await signIn();
  const { id } = await brokenPageWatch();
  await ownedBy(session, id);
  await setFailureCount(id, 4);
  await fail(id);
  const values = await valuesOf(id);
  const confirmed = await request('POST', `/watches/${id}/confirm`, { headers: bearer(session) });
  assertStatus(confirmed, 409, 'confirm');
  assert.deepEqual(await valuesOf(id), values);
  assertBrokenAlert(await alertsOf(id), id);
  assertStatus(await request('DELETE', `/watches/${id}`, { headers: bearer(session) }), 204, 'delete');
  assert.equal(await watchRow(id), undefined);
  assert.deepEqual(await checksOf(id), []);
  assert.deepEqual(await alertsOf(id), []);
});

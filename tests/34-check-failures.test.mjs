// A page problem on a scheduled Check is a Failure; a value equal to the Baseline and a Change reset
// the count (ticket #17).
//
// R1  each of the five reasons on a first look records one "failed" Check with the reason, counts one
//     Failure, makes no Change or Alert, keeps the values, and has no second look
// R2  the same on a second look, however old it is
// R3  a value over 2,000 characters is a Failure (value_too_long); exactly 2,000 is a value
// R4  a value equal to the Baseline on either look sets the count to 0 and changes nothing else
// R5  a Change sets the count to 0
// R12 the same job twice, or an outdated one, counts once and reads no page; only a recorded result
//     resets the count
// R13 a skipped late first look, our own errors and first Checks of Pending Watches do not count
// R14 a Failure is saved with the Watch locked, and only if it is still Active
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient, purgePlainQueue, quietStack } from './alert-helpers.mjs';
import {
  SECOND_LOOK_SECONDS, REASONS, assertDueIn, breakPage, brokenPageWatch, changesOf, deliver, failureCount,
  farDue, freshJob, freshWorker, reasonsOf, requestCount, secondOf, setFailureCount, showValue, timeText,
  valuesOf, waitForRead, watchShowing, fail,
} from './failure-helpers.mjs';
import {
  closeQueueClient, createWatchOn, html, newSession, setPage, waitForQueueEmpty, watchRow,
} from './first-check-helpers.mjs';
import { cleanup, composeArgs, logs, run, sleep, sql, trySql, waitFor } from './helpers.mjs';
import {
  checksOf, closeSchedulerQueueClient, executionDue, executionFor, idOf, plainQueueCounts, sendPlainJob,
  waitForPlainQueueEmpty,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

async function assertOneFailure({ id, page }, reason, before, look) {
  const what = `${reason} on the ${look} look`;
  assert.deepEqual(await reasonsOf(id), [['failed', reason]], what);
  assert.equal(await failureCount(id), 1, what);
  const { next_due_at: due, ...values } = await valuesOf(id);
  const { next_due_at: dueBefore, ...valuesBefore } = before;
  assert.deepEqual(values, valuesBefore, `${what}: the status, the values or the stored reason changed`);
  assert.notEqual(due, dueBefore, `${what}: no retry was planned`);
  assert.deepEqual(await changesOf(id), [], what);
  assert.deepEqual(await alertsOf(id), [], what);
  assert.equal(await requestCount(page), 1, `${what}: the page was not read exactly once`);
}

for (const [look, jobOf] of [['first', (job) => job], ['second', secondOf]]) {
  const id = look === 'first' ? 'R1' : 'R2';
  for (const reason of REASONS) {
    const tag = reason === 'value_too_long' ? `[${id}][R3]` : `[${id}]`;
    test(`${tag} ${reason} on a ${look} look is one Failure: a "failed" Check with the reason, no Change, same values`, async () => {
      await freshWorker();
      const watch = await brokenPageWatch(reason);
      const before = await valuesOf(watch.id);
      const job = jobOf(await freshJob(watch.id));
      // A retry moves the execution to the time of the next attempt.
      const due = await executionDue(job.executionId);
      await deliver(job);
      await assertOneFailure(watch, reason, before, look);
      const [check] = await checksOf(watch.id);
      assert.equal((await sql(`select '${check.due_at}'::timestamptz = '${due}'::timestamptz`))[0], 't');
    });
  }
}

test('[R2] a value that differs on the first look and cannot be read on the second is one Failure, added to the earlier ones', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('new', 'old');
  await setFailureCount(id, 2);
  await sendPlainJob(await freshJob(id));
  await waitForRead(page);
  await breakPage(page, 'blocked');
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await reasonsOf(id), [['failed', 'blocked']]);
  assert.equal(await failureCount(id), 3);
  assert.deepEqual(await changesOf(id), []);
  const { baseline, observed_value: observed, status } = await watchRow(id);
  assert.deepEqual([baseline, observed, status], ['old', 'old', 'active']);
});

test('[R2][R13] an unreadable second look counts however old it is', async () => {
  await freshWorker();
  const { id } = await brokenPageWatch('page_gone');
  await deliver(secondOf(await executionFor(id, `now() - interval '2 hours'`)));
  assert.deepEqual(await reasonsOf(id), [['failed', 'page_gone']]);
  assert.equal(await failureCount(id), 1);
});

test('[R3] a value of exactly 2,000 characters is a value, not a Failure; one more is value_too_long', async () => {
  await freshWorker();
  const longest = 'y'.repeat(2000);
  const { id, page } = await watchShowing(longest, 'old');
  await setFailureCount(id, 2);
  await deliver(secondOf(await freshJob(id)));
  assert.deepEqual(await reasonsOf(id), [['changed', null]]);
  assert.equal((await watchRow(id)).baseline, longest);
  assert.equal(await failureCount(id), 0);

  await showValue(page, 'y'.repeat(2001));
  await deliver(secondOf(await freshJob(id)));
  assert.deepEqual(await reasonsOf(id), [['changed', null], ['failed', 'value_too_long']]);
  assert.equal((await watchRow(id)).baseline, longest);
  assert.equal(await failureCount(id), 1);
});

for (const [look, jobOf] of [['first', (job) => job], ['second', secondOf]]) {
  test(`[R4] a value equal to the Baseline on the ${look} look sets the count to 0 and changes nothing else`, async () => {
    await freshWorker();
    const { id, page } = await watchShowing('steady', 'steady');
    await setFailureCount(id, 4);
    const job = jobOf(await freshJob(id));
    const before = await valuesOf(id);
    await deliver(job);
    assert.deepEqual(await reasonsOf(id), [['unchanged', null]]);
    assert.equal(await failureCount(id), 0);
    assert.deepEqual(await valuesOf(id), before);
    assert.deepEqual(await changesOf(id), []);
    assert.deepEqual(await alertsOf(id), []);
    assert.equal(await requestCount(page), 1);
  });
}

test('[R4] a value that differs and then returns to the Baseline sets the count to 0', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('glitch', 'steady');
  await setFailureCount(id, 3);
  await sendPlainJob(await freshJob(id));
  await waitForRead(page);
  await showValue(page, 'steady');
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await reasonsOf(id), [['unchanged', null]]);
  assert.equal(await failureCount(id), 0);
});

test(`[R5] a Change sets the count to 0, and the first look that differs does not do it before`, async () => {
  await freshWorker();
  const { id, page } = await watchShowing('new', 'old');
  await setFailureCount(id, 3);
  await sendPlainJob(await freshJob(id));
  await waitForRead(page);
  await sleep((SECOND_LOOK_SECONDS * 1000) / 3);
  assert.equal(await failureCount(id), 3, 'the count was reset before the second look');
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await reasonsOf(id), [['changed', null]]);
  assert.equal(await failureCount(id), 0);
  assert.equal((await changesOf(id)).length, 1);
  assert.equal((await alertsOf(id)).length, 1);
});

test('[R12] the same failing job delivered twice counts once and plans one retry', async () => {
  await freshWorker();
  const { id } = await brokenPageWatch();
  const job = await freshJob(id);
  await sendPlainJob(job);
  await sendPlainJob(job);
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await reasonsOf(id), [['failed', 'element_not_found']]);
  assert.equal(await failureCount(id), 1);
  const due = (await watchRow(id)).next_due_at;
  await deliver(job);
  assert.equal(await failureCount(id), 1);
  assert.equal((await watchRow(id)).next_due_at, due, 'a repeated job moved the retry');
  await assertDueIn(id, 900, 'the one retry');
});

test('[R12] a repeated or outdated job neither counts a Failure nor resets the count, even without its Check', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch('unreachable');
  const older = await freshJob(id);
  const used = await fail(id, 'unreachable');
  assert.equal(await failureCount(id), 1);
  // Old Checks are deleted one day: the execution's attempt and the job's last run stop the jobs then.
  await sql(`delete from checks where watch_id = '${id}'`);
  for (const job of [used, older, secondOf(older)]) {
    await breakPage(page, 'unreachable');
    await deliver(job);
    assert.equal(await requestCount(page), 0, 'the repeated or outdated job read the page');
    assert.deepEqual(await checksOf(id), []);
    assert.equal(await failureCount(id), 1);
  }
  await showValue(page, 'old');
  await deliver(older);
  assert.equal(await requestCount(page), 0, 'the outdated job read the page');
  assert.equal(await failureCount(id), 1, 'an outdated success reset the count');
  await deliver(await freshJob(id));
  assert.equal(await failureCount(id), 0);
});

test('[R13] a skipped late first look reads no page and counts nothing', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch();
  await deliver(await executionFor(id, `now() - interval '20 minutes'`));
  assert.equal(await requestCount(page), 0);
  assert.deepEqual(await checksOf(id), []);
  assert.equal(await failureCount(id), 0);
  await fail(id);
  assert.equal(await failureCount(id), 1);
});

test('[R13] when saving a Failure goes wrong, nothing is saved or counted and the job stays on the queue', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch();
  await setFailureCount(id, 1);
  const job = await freshJob(id);
  const before = await watchRow(id);
  // Refuses to plan the retry, the last step of saving a Failure.
  await sql(`create function zz_refuse() returns trigger language plpgsql as $$
      begin if new.status = 'retrying' then raise exception 'zz refused failure'; end if; return new; end $$;
    create trigger zz_refuse before update on job_executions for each row execute function zz_refuse()`);
  try {
    await sendPlainJob(job);
    await waitForRead(page);
    await waitFor('the check worker to hit the refusal', async () => (await logs('check-worker')).includes('zz refused failure'), 20_000);
    const { waiting, inFlight } = await plainQueueCounts();
    assert.equal(waiting + inFlight, 1, 'the failed job was deleted');
    assert.deepEqual(await checksOf(id), [], 'the Check was saved without the count');
    assert.deepEqual(await watchRow(id), before);
  } finally {
    await trySql('drop trigger if exists zz_refuse on job_executions; drop function if exists zz_refuse()');
  }
  await sendPlainJob(job);
  await waitFor('the Check', async () => (await checksOf(id)).length === 1, 30_000);
  assert.equal(await failureCount(id), 2);
  // The failed job would only come back after the visibility timeout.
  await purgePlainQueue();
});

test('[R13] a first Check that cannot read the page counts no Failure', async () => {
  await quietStack();
  const session = await newSession();
  const page = await setPage(html('<p>no such element</p>'));
  const id = await createWatchOn(session, page.address);
  await waitFor('the first Check to store its reason', async () => (await watchRow(id)).failure_reason !== null, 60_000);
  await waitForQueueEmpty();
  const row = await watchRow(id);
  assert.equal(row.failure_count, 0);
  assert.equal(row.status, 'pending');
  assert.equal(row.failure_reason, 'element_not_found');
  assert.deepEqual(await checksOf(id), []);
  assert.deepEqual(await alertsOf(id), []);
});

// A transaction that locks one Watch, changes it and commits after `seconds`. Resolves once the
// lock is held.
async function holdWatch(id, assignments, seconds) {
  const marker = `pg_sleep(${seconds})`;
  const statement = `begin; select 1 from watches where ${idOf(id)} for update; ` +
    `update watches set ${assignments} where ${idOf(id)}; select ${marker}; commit;`;
  const finished = run('docker', composeArgs([
    'exec', '-T', 'db', 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"', 'sh', statement,
  ]), { timeout: 120_000 });
  await waitFor('the lock to be held', async () =>
    Number((await sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${marker}%' and pid <> pg_backend_pid()`))[0]) > 0, 30_000);
  return { finished };
}

test('[R14] a Failure waits for the lock on the Watch, and the fifth makes it Broken', async () => {
  await freshWorker();
  const { id, page } = await brokenPageWatch();
  await setFailureCount(id, 4);
  const job = await freshJob(id);
  const { finished } = await holdWatch(id, 'baseline = baseline', 14);
  await sendPlainJob(job);
  await waitForRead(page);
  await sleep(2000);
  assert.deepEqual(await checksOf(id), [], 'a Failure was saved while the Watch was locked');
  assert.equal((await finished).code, 0, 'the locking transaction failed');
  await waitForPlainQueueEmpty(45_000);
  assert.deepEqual(await reasonsOf(id), [['failed', 'element_not_found']]);
  const row = await watchRow(id);
  assert.equal(row.failure_count, 5);
  assert.equal(row.status, 'broken');
});

for (const status of ['broken', 'pending']) {
  test(`[R14] a Watch that is ${status} by the time its Failure is saved records and counts nothing`, async () => {
    await freshWorker();
    const { id, page } = await brokenPageWatch();
    const { finished } = await holdWatch(id, `status = '${status}'`, 14);
    await sendPlainJob(await freshJob(id));
    await waitForRead(page);
    assert.equal((await finished).code, 0, 'the locking transaction failed');
    await waitForPlainQueueEmpty(45_000);
    assert.deepEqual(await checksOf(id), []);
    assert.equal(await failureCount(id), 0);
    assert.deepEqual(await alertsOf(id), []);
    // Proof that the worker does count Failures.
    const other = await brokenPageWatch();
    await fail(other.id);
    assert.equal(await failureCount(other.id), 1);
  });
}

// An error of our own on a scheduled Check saves nothing; the job is tried 4 times and then set
// aside (ticket #18). The wait between tries is shortened on the local queue.
//
// R1  our own error saves no Check, Change or Alert and keeps the failure count and the Baseline
// R2  the job is delivered 4 times, then is in plain-check-dead and not in plain-check, and nothing
//     sends it again
// R4  if the error stops before the 4th try, the job succeeds and nothing is dead-lettered
// R5  a second look is a job of its own with its own 4 tries
// R7  a page problem is still a Failure, and its job is deleted, not dead-lettered
// R9  a malformed job is still dropped with a warning, not dead-lettered
// R10 a redelivered first look that is by then late is skipped and deleted, not dead-lettered
// R11 the Watch of a set-aside Check stays Active and is checked again at the next interval
// R13 a worker that dies while holding a job uses up one try
// R14 an error of the reader that is not a page problem is our own
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { alertsOf, closePurgeClient } from './alert-helpers.mjs';
import {
  NOT_AN_ADDRESS, PAGE_PROBLEMS, PLAIN, SHORT_WAIT_SECONDS, TRIES, assertNothingDead, closeDeadLetterClient,
  deadJobs, jobCount, takeAndAbandon, waitForDeadLetter, withRefusedSave, withShortWait,
} from './dead-letter-helpers.mjs';
import {
  changesOf, createCheckWorker, failureCount, freshJob, freshWorker, reasonsOf, requestCount,
  secondsUntilNextDue, setFailureCount, showValue, stopCheckWorker, timeText, watchShowing,
} from './failure-helpers.mjs';
import { closeQueueClient, html, setPage, watchRow } from './first-check-helpers.mjs';
import { cleanup, logs, sleep, sql, waitFor } from './helpers.mjs';
import {
  checksOf, clearSchedulerRecord, closeSchedulerQueueClient, executionFor, idOf, insertWatch, runSchedulerOk,
  sendPlainJob, setDue, waitForPlainQueueEmpty, watchOfMessage,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  closeDeadLetterClient();
  await cleanup();
});

// The database refuses to note on the Watch's job that a result was recorded: the first statement of
// a save after the Check.
const savingACheck = (id) => ({
  table: 'jobs', event: 'update',
  when: `new.params @> jsonb_build_object('watchId', '${id}'::text) and new.last_run_at is distinct from old.last_run_at`,
});
const insertingACheck = (id, times) => ({ table: 'checks', event: 'insert', when: `new.watch_id = '${id}'`, times });

async function assertNothingSaved(id, before) {
  assert.deepEqual(await checksOf(id), [], 'a Check was saved');
  assert.deepEqual(await changesOf(id), [], 'a Change was saved');
  assert.deepEqual(await alertsOf(id), [], 'an Alert was saved');
  assert.deepEqual(await watchRow(id), before, 'the Watch changed');
}

// Long enough for one more delivery, if there were one.
const pastAnotherTry = () => sleep(SHORT_WAIT_SECONDS * 2000);

test('[R1][R2][R11] a scheduled Check hit by our own error saves nothing, is tried 4 times, then set aside, and the Watch is checked at the next interval', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('old', 'old');
  await setPage(html('<span id="t">old</span>'), { path: page.path, status: 404 });
  await setFailureCount(id, 2);
  await withShortWait(PLAIN, async () => {
    await withRefusedSave(savingACheck(id), async () => {
      await clearSchedulerRecord();
      await runSchedulerOk();
      // The scheduler has moved the due time; the failing job must leave everything as it is now.
      const before = await watchRow(id);
      await waitForDeadLetter(PLAIN);
      assert.equal(await requestCount(page), TRIES, 'the job was not delivered 4 times');
      await pastAnotherTry();
      assert.equal(await requestCount(page), TRIES, 'the set-aside job was delivered again');
      assert.equal(await jobCount(PLAIN), 0);
      const dead = await deadJobs(PLAIN);
      assert.deepEqual(await Promise.all(dead.map(watchOfMessage)), [id]);
      await assertNothingSaved(id, before);
      assert.equal(before.status, 'active');
      assert.equal(before.failure_count, 2);
      assert.equal(before.baseline, 'old');
      const left = await secondsUntilNextDue(id);
      assert.ok(left > 0 && left <= 15 * 60, `the Watch is due in ${left} s, not within the interval`);
    });
    // The next interval, with the error gone.
    await showValue(page, 'old');
    await setDue(id, `now() - interval '1 minute'`);
    await clearSchedulerRecord();
    await runSchedulerOk();
    // The scheduler delays a job by up to 59 seconds.
    await waitFor('the next Check', async () => (await checksOf(id)).length === 1, 100_000);
    assert.deepEqual(await reasonsOf(id), [['unchanged', null]]);
    assert.equal(await failureCount(id), 0);
  });
});

test('[R4] when our own error stops before the 4th try, the job succeeds and nothing is dead-lettered', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('old', 'old');
  await setFailureCount(id, 2);
  await withShortWait(PLAIN, async () => {
    await withRefusedSave(insertingACheck(id, TRIES - 1), async (tried) => {
      await sendPlainJob(await freshJob(id));
      await waitFor('the Check', async () => (await checksOf(id)).length === 1, 60_000);
      await waitForPlainQueueEmpty(45_000);
      assert.equal(await tried(), TRIES);
    });
    assert.equal(await requestCount(page), TRIES);
    assert.deepEqual(await reasonsOf(id), [['unchanged', null]]);
    assert.equal(await failureCount(id), 0);
    await assertNothingDead(PLAIN);
  });
});

test('[R1][R2][R5] our own error on a second look saves no Check, Change or Alert, and that job has 4 tries of its own', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('new', 'old');
  await setFailureCount(id, 2);
  await withShortWait(PLAIN, async () => {
    // Refusing the Alert, the last step, so that the Check and the Change before it must be undone.
    await withRefusedSave({ table: 'alerts', event: 'insert', when: `new.watch_id = '${id}'` }, async () => {
      const job = await freshJob(id);
      const before = await watchRow(id);
      await sendPlainJob(job);
      await waitForDeadLetter(PLAIN);
      assert.equal(await requestCount(page), 1 + TRIES, 'not one first look and 4 tries of the second');
      assert.deepEqual(await deadJobs(PLAIN), [{ ...job, step: 2 }]);
      await assertNothingSaved(id, before);
    });
  });
});

test('[R7] a page problem on a scheduled Check is still one Failure, and its job is deleted, not dead-lettered', async () => {
  await freshWorker();
  await withShortWait(PLAIN, async () => {
    for (const { name, address, options, reason } of PAGE_PROBLEMS) {
      const page = address ? undefined : await setPage(html('<span id="t">old</span>'), options);
      const id = await insertWatch({ address: address ?? page.address, baseline: 'old' });
      await sendPlainJob(await freshJob(id));
      await waitForPlainQueueEmpty(45_000);
      assert.deepEqual(await reasonsOf(id), [['failed', reason]], name);
      assert.equal(await failureCount(id), 1, name);
      if (page) assert.equal(await requestCount(page), 1, `${name}: the job was delivered again`);
    }
    await pastAnotherTry();
    await assertNothingDead(PLAIN);
  });
});

test('[R9] a malformed job is still dropped with a warning, not dead-lettered', async () => {
  await freshWorker();
  await withShortWait(PLAIN, async () => {
    const warnings = async () => (await logs('check-worker')).split('\n').filter((line) => line.includes('WARN')).length;
    const before = await warnings();
    await sendPlainJob('not a job');
    await sendPlainJob({ executionId: 'not-an-id', attempt: 1 });
    await waitFor('two warnings', async () => (await warnings()) >= before + 2, 45_000);
    await waitForPlainQueueEmpty(45_000);
    await pastAnotherTry();
    assert.equal(await warnings(), before + 2, 'a malformed job was delivered again');
    await assertNothingDead(PLAIN);
  });
});

test('[R10] a first look that is late by the time it is redelivered is skipped and deleted, not dead-lettered', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('old', 'old');
  // Late 8 seconds from now: the first delivery is in time, the next one, 12 seconds later, is not.
  await withShortWait(PLAIN, async () => {
    await withRefusedSave(insertingACheck(id), async (tried) => {
      const job = await executionFor(id, `now() - interval '15 minutes' + interval '8 seconds'`);
      const before = await watchRow(id);
      await sendPlainJob(job);
      await waitFor('the first try', async () => (await tried()) === 1, 30_000);
      await waitForPlainQueueEmpty(45_000);
      assert.equal(await requestCount(page), 1, 'the late job read the page');
      assert.equal(await tried(), 1);
      await assertNothingSaved(id, before);
      await assertNothingDead(PLAIN);
    });
  }, 12);
});

test('[R13] a worker that dies while holding a job uses up one of the 4 tries', async () => {
  await freshWorker();
  const { id, page } = await watchShowing('old', 'old');
  await stopCheckWorker();
  await withShortWait(PLAIN, async () => {
    await withRefusedSave(insertingACheck(id), async () => {
      const job = await freshJob(id);
      await sendPlainJob(job);
      await takeAndAbandon(PLAIN);
      await createCheckWorker();
      await waitForDeadLetter(PLAIN);
      assert.equal(await requestCount(page), TRIES - 1, 'the abandoned try did not count');
      assert.deepEqual(await deadJobs(PLAIN), [job]);
    });
  });
});

test('[R14][R1][R2] an error of the reader that is not a page problem saves no Failure and sets the scheduled job aside', async () => {
  await freshWorker();
  const id = await insertWatch({ address: NOT_AN_ADDRESS, baseline: 'old' });
  await setFailureCount(id, 2);
  await withShortWait(PLAIN, async () => {
    const job = await freshJob(id);
    const before = await watchRow(id);
    await sendPlainJob(job);
    await waitForDeadLetter(PLAIN);
    assert.deepEqual(await deadJobs(PLAIN), [job]);
    await assertNothingSaved(id, before);
    assert.equal((await watchRow(id)).status, 'active');
  });
});

// An error of our own on a first Check saves nothing; the job is tried 4 times and then set aside
// (ticket #18). The wait between tries is shortened on the local queue.
//
// R3  the job is delivered 4 times, then is in first-check-dead and not in first-check, and the Watch
//     stays Pending without a value or a reason
// R4  if the error stops before the 4th try, the job succeeds and nothing is dead-lettered
// R7  a page problem still stores its reason, and its job is deleted, not dead-lettered
// R9  a malformed job is still dropped with a warning, not dead-lettered
// R14 an error of the reader that is not a page problem is our own
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  FIRST, NOT_AN_ADDRESS, PAGE_PROBLEMS, SHORT_WAIT_SECONDS, TRIES, assertNothingDead, closeDeadLetterClient,
  deadJobs, jobCount, waitForDeadLetter, withRefusedSave, withShortWait,
} from './dead-letter-helpers.mjs';
import {
  closeQueueClient, html, sendFirstCheckMessage, sendJob, setPage, shopRequests, startFirstCheckStack, waitForQueueEmpty, watchRow,
} from './first-check-helpers.mjs';
import { cleanup, logs, sleep, waitFor } from './helpers.mjs';
import { closeSchedulerQueueClient, insertWatch } from './scheduler-helpers.mjs';

let stack;
const started = () => (stack ??= startFirstCheckStack());
after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closeDeadLetterClient();
  await cleanup();
});

// A Pending Watch that has not been read yet, with no job on the queue.
const pendingWatch = (address) =>
  insertWatch({ status: 'pending', address, baseline: null, observed: null, due: null });

const requestCount = async (page) => (await shopRequests(page.path)).length;
const saving = (id, column) => ({
  table: 'watches', event: 'update', when: `new.id = '${id}' and new.${column} is distinct from old.${column}`,
});
const pastAnotherTry = () => sleep(SHORT_WAIT_SECONDS * 2000);

async function assertUntouched(id, before) {
  const row = await watchRow(id);
  assert.deepEqual(row, before, 'the Watch changed');
  assert.deepEqual([row.status, row.observed_value, row.failure_reason], ['pending', null, null]);
}

for (const [what, column, options] of [
  ['the value', 'observed_value', {}],
  ['the reason of a page problem', 'failure_reason', { status: 404 }],
]) {
  test(`[R3] when saving ${what} of a first Check goes wrong, the job is tried 4 times, then set aside, and the Watch stays Pending with nothing`, async () => {
    await started();
    const page = await setPage(html('<span id="t">19.99</span>'), options);
    const id = await pendingWatch(page.address);
    await withShortWait(FIRST, async () => {
      await withRefusedSave(saving(id, column), async () => {
        const before = await watchRow(id);
        const job = await sendJob(id);
        await waitForDeadLetter(FIRST);
        assert.equal(await requestCount(page), TRIES, 'the job was not delivered 4 times');
        await pastAnotherTry();
        assert.equal(await requestCount(page), TRIES, 'the set-aside job was delivered again');
        assert.equal(await jobCount(FIRST), 0);
        assert.deepEqual(await deadJobs(FIRST), [job]);
        await assertUntouched(id, before);
      });
    });
  });
}

test('[R4] when our own error stops before the 4th try, the first Check gives the value and nothing is dead-lettered', async () => {
  await started();
  const page = await setPage(html('<span id="t">19.99</span>'));
  const id = await pendingWatch(page.address);
  await withShortWait(FIRST, async () => {
    await withRefusedSave({ ...saving(id, 'observed_value'), times: TRIES - 1 }, async (tried) => {
      await sendJob(id);
      await waitFor('the value', async () => (await watchRow(id)).observed_value === '19.99', 60_000);
      await waitForQueueEmpty();
      assert.equal(await tried(), TRIES);
    });
    assert.equal(await requestCount(page), TRIES);
    await assertNothingDead(FIRST);
  });
});

test('[R7] a page problem on a first Check still stores its reason, and its job is deleted, not dead-lettered', async () => {
  await started();
  await withShortWait(FIRST, async () => {
    for (const { name, address, options, reason } of PAGE_PROBLEMS) {
      const page = address ? undefined : await setPage(html('<span id="t">19.99</span>'), options);
      const id = await pendingWatch(address ?? page.address);
      await sendJob(id);
      await waitFor(`a reason for ${name}`, async () => (await watchRow(id)).failure_reason !== null, 60_000);
      await waitForQueueEmpty();
      const row = await watchRow(id);
      assert.deepEqual([row.status, row.observed_value, row.failure_reason], ['pending', null, reason], name);
      if (page) assert.equal(await requestCount(page), 1, `${name}: the job was delivered again`);
    }
    await pastAnotherTry();
    await assertNothingDead(FIRST);
  });
});

test('[R9] a malformed first Check job is still dropped with a warning, not dead-lettered', async () => {
  await started();
  await withShortWait(FIRST, async () => {
    // The worker logs under its own name; each malformed job gives one warning.
    const warnings = async () => (await logs('worker')).split('\n').filter((line) => line.includes('WARN')).length;
    const before = await warnings();
    await sendFirstCheckMessage({ executionId: 'not-an-id', attempt: 1 });
    await sendFirstCheckMessage({ executionId: null, attempt: 1 });
    await waitFor('two warnings', async () => (await warnings()) >= before + 2, 60_000);
    await waitForQueueEmpty();
    await pastAnotherTry();
    assert.equal(await warnings(), before + 2, 'a malformed job was delivered again');
    await assertNothingDead(FIRST);
  });
});

test('[R14] an error of the reader that is not a page problem gives no reason, and the first Check job is set aside', async () => {
  await started();
  const id = await pendingWatch(NOT_AN_ADDRESS);
  await withShortWait(FIRST, async () => {
    const before = await watchRow(id);
    const job = await sendJob(id);
    await waitForDeadLetter(FIRST);
    assert.deepEqual(await deadJobs(FIRST), [job]);
    await assertUntouched(id, before);
  });
});

// The metric lines behind the operator alarms (ticket #34). The scheduler and the Alert sender print
// each metric as one raw JSON line on stdout in CloudWatch's embedded metric format (EMF), which the
// awslogs driver turns into metrics on AWS. The tests read those lines from the services' own output;
// the alarms themselves are checked by infra/env/tests/alarms.tftest.hcl.
//
// R3  the Alert sender prints OldestUnsentAlertSeconds after each round and at least every 30 s, also
//     while paused: the age of the oldest Alert neither sent nor set aside, or 0 if none
// R4  the Alert sender prints AlertsSetAside = 1 each time an Alert is set aside, and only then
// R5  a scheduler run that claims its minute prints SchedulerRuns = 1; one that finds the minute
//     claimed prints nothing
// R6  that run also prints Checks, ChecksChanged and ChecksFailed: the Checks saved in the previous
//     calendar minute (database time), 0 included
// R9  each line is a single JSON object with `_aws` (Timestamp, CloudWatchMetrics) in the Peekaboo
//     namespace with no dimension, and the value of each metric it declares
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  INTERVAL, NEVER, SENDER, alertsOf, closePurgeClient, createSender, insertAlert, insertAlertFor, quietStack, reset,
  setInbox, stopSender,
} from './alert-helpers.mjs';
import { DELAYS, LONG_WAITS, PAUSED, alertOf, waitForAttempts, waitForPaused } from './alert-retry-helpers.mjs';
import { closeQueueClient } from './first-check-helpers.mjs';
import { cleanup, inspect, run, sleep, sql, waitFor } from './helpers.mjs';
import {
  closeSchedulerQueueClient, idOf, insertWatch, resetState, runSchedulerOk, withinOneMinute,
} from './scheduler-helpers.mjs';

after(async () => {
  closeQueueClient();
  closeSchedulerQueueClient();
  closePurgeClient();
  await cleanup();
});

// The metric lines --------------------------------------------------------------------------------

// The EMF lines of some stdout: whole lines that are a JSON object with an `_aws` member. Each is
// checked against the format, and returned with the time it was printed.
function metricLines(stdout) {
  const lines = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.includes('"_aws"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      assert.fail(`a metric line is not one raw JSON object: ${line}`);
    }
    const { _aws: aws } = entry;
    assert.equal(typeof aws?.Timestamp, 'number', `no Timestamp in milliseconds: ${line}`);
    assert.ok(Math.abs(aws.Timestamp - Date.now()) < 15 * 60_000, `the Timestamp is not the time of printing: ${line}`);
    assert.ok(Array.isArray(aws.CloudWatchMetrics) && aws.CloudWatchMetrics.length > 0, `no CloudWatchMetrics: ${line}`);
    for (const directive of aws.CloudWatchMetrics) {
      assert.equal(directive.Namespace, 'Peekaboo', `not in the Peekaboo namespace: ${line}`);
      assert.deepEqual((directive.Dimensions ?? []).flat(), [], `a metric must have no dimension: ${line}`);
      for (const { Name } of directive.Metrics) {
        assert.equal(typeof entry[Name], 'number', `${Name} has no number value: ${line}`);
      }
    }
    lines.push(entry);
  }
  return lines;
}

// The values of one metric, in the order they were printed.
const valuesOf = (lines, name) =>
  lines.filter((entry) => entry._aws.CloudWatchMetrics.some((d) => d.Metrics.some((m) => m.Name === name)))
    .map((entry) => ({ value: entry[name], at: entry._aws.Timestamp }));

// The metric lines that the current Alert sender container printed on stdout.
async function senderLines() {
  const { Id } = await inspect(SENDER);
  const { stdout } = await run('docker', ['logs', Id]);
  return metricLines(stdout);
}

// Waits until the sender has printed a value of `name` that `accept` takes, and returns it.
const senderValue = (name, accept, timeout = 30_000) =>
  waitFor(`the Alert sender to print ${name}`, async () =>
    valuesOf(await senderLines(), name).findLast(({ value }) => accept(value)), timeout);

// The scheduler ------------------------------------------------------------------------------------

// One scheduler run, and the metric lines it printed.
const schedulerRun = async () => metricLines((await runSchedulerOk()).stdout);

// The one value of a metric in a run's lines.
function oneValue(lines, name) {
  const values = valuesOf(lines, name);
  assert.equal(values.length, 1, `${name} must be printed once by the run, not ${values.length} times`);
  return values[0].value;
}

const fresh = async () => {
  await quietStack();
  await resetState();
};

test('[R5][R6][R9] a run that claims its minute prints SchedulerRuns = 1 and Check counts of 0; a run in a claimed minute prints nothing', async () => {
  await fresh();
  const { first, second } = await withinOneMinute(async () => {
    await resetState();
    return { first: await schedulerRun(), second: await schedulerRun() };
  });
  assert.equal(oneValue(first, 'SchedulerRuns'), 1);
  assert.equal(oneValue(first, 'Checks'), 0);
  assert.equal(oneValue(first, 'ChecksChanged'), 0);
  assert.equal(oneValue(first, 'ChecksFailed'), 0);
  assert.deepEqual(second, [], 'a run that found its minute claimed printed a metric');
});

test('[R6][R9] the Check counts cover exactly the Checks saved in the previous calendar minute', async () => {
  await fresh();
  const lines = await withinOneMinute(async () => {
    await resetState();
    const watch = await insertWatch({ due: `now() + interval '1 hour'` });
    const minute = `date_trunc('minute', now())`;
    // `rows` Checks of one result, saved at `at` plus n seconds.
    const add = (rows, result, at) => sql(`insert into checks (watch_id, due_at, result, value, failure_reason, created_at)
      select '${watch}', now() - interval '1 day' + (random() * 1e9)::bigint * interval '1 microsecond', '${result}',
        ${result === 'failed' ? `null, 'unreachable'` : `'x', null`}, ${at} + n * interval '1 second'
      from generate_series(0, ${rows - 1}) n`);
    // The previous minute, from its first instant: 6 unchanged, 3 changed and 2 failed.
    await add(6, 'unchanged', `${minute} - interval '1 minute'`);
    await add(3, 'changed', `${minute} - interval '1 minute'`);
    await add(2, 'failed', `${minute} - interval '30 seconds'`);
    // Outside it: the current minute from its first instant, and the minute before.
    await add(2, 'changed', minute);
    await add(1, 'failed', minute);
    await add(4, 'failed', `${minute} - interval '1 minute' - interval '4 seconds'`);
    return schedulerRun();
  });
  assert.equal(oneValue(lines, 'SchedulerRuns'), 1);
  assert.equal(oneValue(lines, 'Checks'), 11);
  assert.equal(oneValue(lines, 'ChecksChanged'), 3);
  assert.equal(oneValue(lines, 'ChecksFailed'), 2);
});

// The Alert sender ---------------------------------------------------------------------------------

const minutesAgo = (minutes) => `now() - interval '${minutes} minutes'`;

test('[R3][R9] after each round the sender prints the age of the oldest unsent Alert, about 720 s for one of 12 minutes', async () => {
  await reset();
  // It fails, waits an hour and stays unsent.
  const old = await insertAlertFor({ createdAt: minutesAgo(12) });
  const newer = await insertAlert({ createdAt: minutesAgo(2) });
  await setInbox('fail', old.email);
  await createSender({ [INTERVAL]: 1, [DELAYS]: LONG_WAITS });
  await waitForAttempts(old.watchId, 1, 60_000);
  await waitFor('the newer Alert to be sent', async () => (await alertOf(newer.watchId)).sent_at, 30_000);
  // A value printed after those rounds.
  const since = Date.now();
  const { value } = await waitFor('a value of OldestUnsentAlertSeconds after the rounds', async () =>
    valuesOf(await senderLines(), 'OldestUnsentAlertSeconds').find(({ at }) => at > since), 30_000);
  assert.ok(value >= 715 && value <= 790, `printed ${value}, not about 720`);
});

test('[R3] Alerts that are sent or set aside do not count: with none unsent the sender prints 0', async () => {
  await reset();
  const sent = await insertAlert({ createdAt: minutesAgo(30) });
  const setAside = await insertAlert({ createdAt: minutesAgo(40) });
  await sql(`update alerts set sent_at = now() where watch_id = '${sent.watchId}'`);
  await sql(`update alerts set set_aside_at = now(), attempts = 5 where watch_id = '${setAside.watchId}'`);
  await createSender({ [INTERVAL]: 1 });
  await senderValue('OldestUnsentAlertSeconds', (value) => value === 0);
  const values = valuesOf(await senderLines(), 'OldestUnsentAlertSeconds');
  assert.ok(values.length > 0 && values.every(({ value }) => value === 0), `printed ${values.map((v) => v.value)}`);

  // An unsent one counts again. It fails, and waits an hour.
  await setInbox('fail');
  const unsent = await insertAlertFor({ createdAt: minutesAgo(15) });
  await sql(`update alerts set attempts = 1, next_attempt_at = now() + interval '1 hour' where watch_id = '${unsent.watchId}'`);
  await senderValue('OldestUnsentAlertSeconds', (value) => value >= 895 && value <= 960);
});

test('[R3] a paused sender still prints the age of the oldest unsent Alert, at least every 30 s by default', async () => {
  await reset();
  const alert = await insertAlert({ createdAt: minutesAgo(12) });
  await createSender({ [PAUSED]: 'true', [INTERVAL]: null });
  await waitForPaused();
  const values = await waitFor('two values of OldestUnsentAlertSeconds', async () => {
    const found = valuesOf(await senderLines(), 'OldestUnsentAlertSeconds');
    return found.length >= 2 ? found : false;
  }, 50_000);
  for (const { value } of values) assert.ok(value >= 715 && value <= 790, `printed ${value}, not about 720`);
  assert.ok(values[1].at - values[0].at <= 35_000, `${values[1].at - values[0].at} ms between two values`);
  assert.equal((await alertOf(alert.watchId)).sent_at, null, 'a paused sender sent the Alert');
  await stopSender();
});

test('[R4][R9] the sender prints AlertsSetAside = 1 when an Alert is set aside, and nothing for a failure that will be retried', async () => {
  await reset();
  const last = await insertAlertFor();
  await sql(`update alerts set attempts = 4 where watch_id = '${last.watchId}'`);
  const retried = await insertAlertFor();
  await setInbox('fail');
  await createSender({ [INTERVAL]: 1, [DELAYS]: LONG_WAITS });
  await waitFor('the Alert to be set aside', async () => (await alertOf(last.watchId)).set_aside_at, 60_000);
  await waitForAttempts(retried.watchId, 1, 60_000);
  // A few more rounds, which must not print it again.
  await sleep(3000);
  const values = valuesOf(await senderLines(), 'AlertsSetAside');
  assert.deepEqual(values.map(({ value }) => value), [1], 'AlertsSetAside must be printed once, with the value 1');
  assert.equal((await alertsOf(retried.watchId))[0].set_aside_at, null);
});

test('[R4] a sender that sets nothing aside never prints AlertsSetAside, though it prints its other metric', async () => {
  await reset();
  const alert = await insertAlert();
  await createSender({ [INTERVAL]: NEVER });
  await waitFor('the Alert to be sent', async () => (await alertOf(alert.watchId)).sent_at, 30_000);
  await senderValue('OldestUnsentAlertSeconds', (value) => value === 0);
  assert.deepEqual(valuesOf(await senderLines(), 'AlertsSetAside'), []);
  await sql(`delete from watches where ${idOf(alert.watchId)}`);
});

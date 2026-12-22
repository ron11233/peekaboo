import type { DataSource } from 'typeorm';
import { LOAD_TEST_SUBJECTS } from './load-test-users.js';

export interface Delay {
  p50: number;
  p95: number;
  max: number;
}

export interface Minute {
  minute: string;
  unchanged: number;
  changed: number;
  failed: number;
  checksPerSecond: number;
}

// The thresholds of a judged run (ticket #37), from --judge-from to now. It passes with at least
// this many Checks per second, a p95 delay of at most this many seconds, and at most this share of
// the Active load-test Watches still overdue at the end.
export const THRESHOLDS = { minChecksPerSecond: 10.5, maxP95DelaySeconds: 90, maxOverduePercent: 1 };

export interface Judgement {
  from: string;
  checks: number;
  checksPerSecond: number;
  // Null without Checks.
  p95DelaySeconds: number | null;
  overduePercent: number;
  rateOk: boolean;
  delayOk: boolean;
  overdueOk: boolean;
  pass: boolean;
  thresholds: typeof THRESHOLDS;
}

// What the report shows, also printed as its last line, in JSON.
export interface LoadTestReport {
  since: string;
  until: string;
  checks: { total: number; unchanged: number; changed: number; failed: number };
  checksPerSecond: number;
  perMinute: Minute[];
  // Saved minus due time of each Check. Null for a method without Checks.
  delaySeconds: { overall: Delay | null; plain: Delay | null; browser: Delay | null };
  failureReasons: Record<string, number>;
  stillOverdue: number;
  alerts: { created: number; sent: number };
  // Only with --judge-from.
  judgement: Judgement | null;
}

// The Checks of load-test Watches saved since $1, with their delay and reading method.
const CHECKS = `SELECT c.result, c.failure_reason, c.created_at, coalesce(w.reading_method, 'plain') AS method,
    extract(epoch FROM c.created_at - c.due_at)::float8 AS delay
  FROM checks c JOIN watches w ON w.id = c.watch_id JOIN users u ON u.id = w.user_id
  WHERE u.google_subject LIKE '${LOAD_TEST_SUBJECTS}' AND c.created_at >= $1`;
const OF_LOAD_TEST = `JOIN users u ON u.id = w.user_id WHERE u.google_subject LIKE '${LOAD_TEST_SUBJECTS}'`;

const round = (value: number, places = 3) => Number(value.toFixed(places));

// The start of the window: the given time, or by default when the newest load-test User was written.
export async function windowStart(dataSource: DataSource, since: string | undefined): Promise<string> {
  if (since !== undefined) {
    const [{ start }] = await dataSource.query(`SELECT to_json($1::timestamptz) #>> '{}' AS start`, [since]);
    return start;
  }
  const [{ start }] = await dataSource.query(
    `SELECT to_json(max(created_at)) #>> '{}' AS start FROM users WHERE google_subject LIKE $1`,
    [LOAD_TEST_SUBJECTS],
  );
  if (!start) throw new Error('There are no load-test Users: run the seed first, or give --since <time>');
  return start;
}

// Reads the database only. Only load-test Watches count. With judgeFrom, also judges the Checks saved
// from then to now against THRESHOLDS.
export async function loadTestReport(dataSource: DataSource, since: string, judgeFrom?: string): Promise<LoadTestReport> {
  const [{ until, seconds }] = await dataSource.query(
    `SELECT to_json(now()) #>> '{}' AS until, greatest(extract(epoch FROM now() - $1::timestamptz)::float8, 1) AS seconds`,
    [since],
  );
  const minutes: { minute: string; unchanged: number; changed: number; failed: number }[] = await dataSource.query(
    `SELECT to_json(date_trunc('minute', created_at)) #>> '{}' AS minute,
       count(*) FILTER (WHERE result = 'unchanged')::int AS unchanged,
       count(*) FILTER (WHERE result = 'changed')::int AS changed,
       count(*) FILTER (WHERE result = 'failed')::int AS failed
     FROM (${CHECKS}) c GROUP BY 1 ORDER BY 1`,
    [since],
  );
  const delays: ({ method: string | null } & Delay)[] = await dataSource.query(
    `SELECT method, percentile_cont(0.5) WITHIN GROUP (ORDER BY delay) AS p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY delay) AS p95, max(delay) AS max
     FROM (${CHECKS}) c GROUP BY ROLLUP (method)`,
    [since],
  );
  const reasons: { reason: string; count: number }[] = await dataSource.query(
    `SELECT failure_reason AS reason, count(*)::int AS count FROM (${CHECKS}) c
     WHERE result = 'failed' GROUP BY 1 ORDER BY 2 DESC, 1`,
    [since],
  );
  const [{ overdue, active }] = await dataSource.query(
    `SELECT count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM jobs j JOIN job_executions e ON e.job_id = j.id
         WHERE j.params @> jsonb_build_object('watchId', w.id) AND e.status IN ('pending', 'retrying')
           AND e.scheduled_at < now() - interval '1 minute'))::int AS overdue,
       count(*)::int AS active
     FROM watches w ${OF_LOAD_TEST} AND w.status = 'active'`,
  );
  const [alerts] = await dataSource.query(
    `SELECT count(*)::int AS created, count(a.sent_at)::int AS sent
     FROM alerts a JOIN watches w ON w.id = a.watch_id ${OF_LOAD_TEST} AND a.created_at >= $1`,
    [since],
  );

  const sum = (key: 'unchanged' | 'changed' | 'failed') => minutes.reduce((total, minute) => total + minute[key], 0);
  const checks = { unchanged: sum('unchanged'), changed: sum('changed'), failed: sum('failed') };
  const total = checks.unchanged + checks.changed + checks.failed;
  const delayOf = (method: string | null): Delay | null => {
    // With no Checks at all, the overall row is there, empty.
    const row = delays.find((delay) => delay.method === method);
    return row?.max != null ? { p50: round(row.p50), p95: round(row.p95), max: round(row.max) } : null;
  };
  return {
    since,
    until,
    checks: { total, ...checks },
    checksPerSecond: round(total / seconds),
    perMinute: minutes.map((minute) => ({
      ...minute,
      checksPerSecond: round((minute.unchanged + minute.changed + minute.failed) / 60),
    })),
    delaySeconds: { overall: delayOf(null), plain: delayOf('plain'), browser: delayOf('browser') },
    failureReasons: Object.fromEntries(reasons.map(({ reason, count }) => [reason, count])),
    stillOverdue: overdue,
    alerts,
    judgement: judgeFrom === undefined ? null : await judge(dataSource, judgeFrom, active ? (overdue / active) * 100 : 0),
  };
}

async function judge(dataSource: DataSource, from: string, overduePercent: number): Promise<Judgement> {
  const [row] = await dataSource.query(
    `SELECT to_json($1::timestamptz) #>> '{}' AS start, count(*)::int AS checks,
       greatest(extract(epoch FROM now() - $1::timestamptz)::float8, 1) AS seconds,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY delay) AS p95
     FROM (${CHECKS}) c`,
    [from],
  );
  const checksPerSecond = round(row.checks / row.seconds);
  const p95DelaySeconds = row.p95 == null ? null : round(row.p95);
  const rateOk = checksPerSecond >= THRESHOLDS.minChecksPerSecond;
  const delayOk = p95DelaySeconds !== null && p95DelaySeconds <= THRESHOLDS.maxP95DelaySeconds;
  const overdueOk = overduePercent <= THRESHOLDS.maxOverduePercent;
  return {
    from: row.start,
    checks: row.checks,
    checksPerSecond,
    p95DelaySeconds,
    overduePercent: round(overduePercent),
    rateOk,
    delayOk,
    overdueOk,
    pass: rateOk && delayOk && overdueOk,
    thresholds: THRESHOLDS,
  };
}

// A table for people to read, without the JSON line.
export function formatReport(report: LoadTestReport): string {
  const pad = (values: (string | number)[], widths: number[]) =>
    values.map((value, at) => (at === 0 ? String(value).padEnd(widths[at]) : String(value).padStart(widths[at]))).join('  ');
  const minuteWidths = [25, 9, 7, 6, 10];
  const delayWidths = [8, 8, 8, 8];
  const delay = (name: string, value: Delay | null) =>
    pad([name, ...(value ? [value.p50, value.p95, value.max] : ['-', '-', '-'])], delayWidths);
  const reasons = Object.entries(report.failureReasons);
  return [
    `Load test report, from ${report.since} to ${report.until}`,
    '',
    `Checks: ${report.checks.total} (unchanged ${report.checks.unchanged}, changed ${report.checks.changed}, ` +
      `failed ${report.checks.failed}), ${report.checksPerSecond} per second over the window`,
    '',
    pad(['Minute', 'unchanged', 'changed', 'failed', 'per second'], minuteWidths),
    ...report.perMinute.map((minute) =>
      pad([minute.minute, minute.unchanged, minute.changed, minute.failed, minute.checksPerSecond], minuteWidths),
    ),
    '',
    'Delay of a Check, saved minus due time, in seconds. It includes the pacing delay of 0 to 59 s, and',
    'for a different value the 10 s before the second look.',
    pad(['', 'p50', 'p95', 'max'], delayWidths),
    delay('overall', report.delaySeconds.overall),
    delay('plain', report.delaySeconds.plain),
    delay('browser', report.delaySeconds.browser),
    '',
    `Failure reasons: ${reasons.length ? reasons.map(([reason, count]) => `${reason} ${count}`).join(', ') : 'none'}`,
    `Still overdue (Active Watches due over 1 minute ago): ${report.stillOverdue}`,
    `Alerts: ${report.alerts.created} created, ${report.alerts.sent} sent`,
    ...(report.judgement ? ['', ...formatJudgement(report.judgement)] : []),
  ].join('\n');
}

// Ends with `Database verdict: PASS` or `FAIL`, which infra/load-test.sh reads.
function formatJudgement(judgement: Judgement): string[] {
  const { thresholds } = judgement;
  const mark = (ok: boolean) => (ok ? 'ok' : 'NOT MET');
  return [
    `Judged from ${judgement.from} to the end: ${judgement.checks} Checks`,
    `  Checks per second: ${judgement.checksPerSecond} (at least ${thresholds.minChecksPerSecond}) ${mark(judgement.rateOk)}`,
    `  p95 delay: ${judgement.p95DelaySeconds ?? '-'} s (at most ${thresholds.maxP95DelaySeconds} s) ${mark(judgement.delayOk)}`,
    `  Still overdue: ${judgement.overduePercent}% of the Active load-test Watches (at most ${thresholds.maxOverduePercent}%) ${mark(judgement.overdueOk)}`,
    `Database verdict: ${judgement.pass ? 'PASS' : 'FAIL'}`,
  ];
}

import { parseArgs } from 'node:util';
import { DataSource } from 'typeorm';
import { databaseOptions } from './database/database-options.js';
import { formatReport, loadTestReport, windowStart } from './load-test/report.js';

// Measures a load test run (ticket #36): `node dist/load-test-report.js [--since <time>] [--judge-from <time>]`.
// The window runs from --since, by default when the seed wrote the newest load-test User, to now.
// --judge-from (ticket #37) also judges the Checks from that time to now, PASS or FAIL. Prints a
// table, then the same as one JSON line. Exits with 1 when the window holds no Checks.
try {
  const { values } = parseArgs({ options: { since: { type: 'string' }, 'judge-from': { type: 'string' } } });
  const judgeFrom = values['judge-from'];
  if (judgeFrom !== undefined && Number.isNaN(Date.parse(judgeFrom))) {
    throw new Error('Option --judge-from must be a time, such as 2026-12-08T10:15:00Z');
  }
  const dataSource = await new DataSource(databaseOptions()).initialize();
  try {
    const report = await loadTestReport(dataSource, await windowStart(dataSource, values.since), judgeFrom);
    if (report.checks.total === 0) {
      console.error(`No Checks in the window, from ${report.since} to ${report.until}`);
      process.exitCode = 1;
    } else {
      console.log(formatReport(report));
      console.log(JSON.stringify(report));
    }
  } finally {
    await dataSource.destroy();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

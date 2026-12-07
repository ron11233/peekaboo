import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { printMetrics } from '../metrics.js';
import { BrowserCheckQueue, PlainCheckQueue, type ScheduledCheckQueue } from '../scheduled-check/check-queues.js';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';
import type { ReadingMethod } from '../watches/watch.entity.js';
import { WEBSITE_CAP, randomStartSecond, readSpreadDelays, spreadDelay } from './pacing.js';

const BATCH_SIZE = 10;

// Clean-up: each batch is its own transaction, and a run deletes at most 20 batches of each kind.
const CLEANUP_BATCH_SIZE = 1000;
const CLEANUP_MAX_BATCHES = 20;

// Pending Watches created more than 24 hours ago, and Checks saved more than 7 days ago, oldest first.
// Rows locked by someone else, such as a Confirm in progress, are skipped. Deleting a Watch also
// deletes its Checks, Changes and Alerts.
// The batch is picked once, in a materialized CTE. As a plain `IN (subquery)`, a nested-loop plan runs
// the subquery again for each row, and SKIP LOCKED then also skips the rows this delete has just
// removed and takes the next ones, so that one statement can delete every old row.
const batchDelete = (table: string, condition: string) =>
  `WITH batch AS MATERIALIZED (
     SELECT id FROM ${table} WHERE ${condition}
     ORDER BY created_at LIMIT ${CLEANUP_BATCH_SIZE} FOR UPDATE SKIP LOCKED)
   DELETE FROM ${table} WHERE id IN (SELECT id FROM batch)`;
const EXPIRED_PENDING_WATCHES = batchDelete('watches', `status = 'pending' AND created_at < now() - interval '24 hours'`);
const OLD_CHECKS = batchDelete('checks', `created_at < now() - interval '7 days'`);

// The Checks saved in the previous calendar minute (database time), for the rate alarms.
const LAST_MINUTE_CHECKS = `SELECT count(*)::int AS checks,
    count(*) FILTER (WHERE result = 'changed')::int AS changed,
    count(*) FILTER (WHERE result = 'failed')::int AS failed
  FROM checks
  WHERE created_at >= date_trunc('minute', now()) - interval '1 minute' AND created_at < date_trunc('minute', now())`;

interface DueWatch {
  id: string;
  due_at: string;
  method: ReadingMethod;
  website: string;
}

// What one run has sent to each website: how many jobs, and the start second of its delays.
type Websites = Map<string, { sent: number; start: number }>;

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  // The queue of each reading method.
  private readonly queues: Record<ReadingMethod, ScheduledCheckQueue>;

  // Whether jobs are spread over the minute (SCHEDULER_SPREAD_DELAYS).
  private readonly spreadDelays = readSpreadDelays(process.env);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    plain: PlainCheckQueue,
    browser: BrowserCheckQueue,
  ) {
    this.queues = { plain, browser };
  }

  // One run: claims the current calendar minute (database time) and sends a job for each due Active
  // Watch to the queue of its reading method, at most 60 per website, then deletes expired Pending
  // Watches and old Checks. Only one run per minute proceeds, and prints the metrics of the operator
  // alarms. `stop` ends the run after the current
  // batch of jobs, without the clean-up.
  async runOnce(stop?: AbortSignal): Promise<void> {
    // For an UPDATE, the postgres driver answers [rows, number of rows].
    const [, claimed] = await this.dataSource.query(
      `UPDATE scheduler_runs SET last_minute = date_trunc('minute', now())
       WHERE last_minute < date_trunc('minute', now())`,
    );
    if (claimed === 0) {
      this.logger.log('This minute is already claimed');
      return;
    }
    // Only the run that claims the minute prints, so that two schedulers do not count twice.
    printMetrics({ SchedulerRuns: 1 });
    await this.printCheckCounts();
    // Watches whose job could not be sent, and methods whose queue is broken: they wait for the next
    // minute's run.
    const failed: string[] = [];
    const broken: ReadingMethod[] = [];
    // Websites that reached the cap are left out of the later batches, like broken queues.
    const websites: Websites = new Map();
    const capped: string[] = [];
    let sent = 0;
    while (!stop?.aborted) {
      const batch = await this.sendBatch(failed, broken, websites, capped);
      sent += batch.sent;
      if (batch.total === 0) break;
      for (const method of batch.broken) {
        broken.push(method);
        this.logger.error(`No job of a batch could be sent to the ${method}-check queue, it is left out of this run`);
      }
      for (const [website, { sent: count }] of websites) {
        if (count >= WEBSITE_CAP && !capped.includes(website)) capped.push(website);
      }
    }
    const cap = capped.length > 0 ? `, websites that reached the cap of ${WEBSITE_CAP}: ${capped.join(', ')}` : '';
    let cleanup = '';
    if (!stop?.aborted) {
      const pending = await this.deleteInBatches('expired Pending Watches', EXPIRED_PENDING_WATCHES);
      const checks = await this.deleteInBatches('old Checks', OLD_CHECKS);
      cleanup = `, deleted ${pending} expired Pending Watch(es), ${checks} old Check(s)`;
    }
    this.logger.log(`Run done: ${sent} job(s) sent, ${failed.length} failed${cap}${cleanup}`);
  }

  // Prints how many Checks were saved in the previous minute, and how many of them found a Change or
  // failed, 0 included. An error is logged and the line skipped.
  private async printCheckCounts(): Promise<void> {
    try {
      const [{ checks, changed, failed }] = await this.dataSource.query(LAST_MINUTE_CHECKS);
      printMetrics({ Checks: checks, ChecksChanged: changed, ChecksFailed: failed });
    } catch (error) {
      this.logger.error(`Could not count the Checks of the last minute: ${error instanceof Error ? error.message : error}`);
    }
  }

  // Runs a delete statement batch by batch until a batch deletes less than a full batch, or the
  // batch limit is reached. An error is logged and ends this kind for this run; the next run tries
  // again. Returns how many rows were deleted.
  private async deleteInBatches(what: string, statement: string): Promise<number> {
    let deleted = 0;
    try {
      for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
        // For a DELETE, the postgres driver answers [rows, number of rows].
        const [, count]: [unknown, number] = await this.dataSource.query(statement);
        deleted += count;
        if (count < CLEANUP_BATCH_SIZE) break;
      }
    } catch (error) {
      this.logger.error(`Could not delete ${what}: ${error instanceof Error ? error.message : error}`);
    }
    return deleted;
  }

  // Locks up to 10 due Watches that nobody else holds, oldest first, and sends their jobs one by one.
  // The next due time moves only for a job that was sent, in the same transaction. A queue is broken
  // when every send to it in the batch failed. A Watch with no reading method counts as plain, and one
  // with no website counts as a website of its page address. A Watch of a website that reached the cap
  // during the batch is not sent and keeps its due time.
  private sendBatch(failed: string[], broken: ReadingMethod[], websites: Websites, capped: string[]) {
    return this.dataSource.transaction(async (manager) => {
      const due: DueWatch[] = await manager.query(
        `SELECT id, to_json(next_due_at) #>> '{}' AS due_at, coalesce(reading_method, 'plain') AS method,
           coalesce(website, page_address) AS website
         FROM watches
         WHERE status = 'active' AND next_due_at <= now() AND id <> ALL($1::uuid[])
           AND coalesce(reading_method, 'plain') <> ALL($2::text[])
           AND coalesce(website, page_address) <> ALL($3::text[])
         ORDER BY next_due_at LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED`,
        [failed, broken, capped],
      );
      // True when due Watches of both methods are waiting, in this batch or after it.
      const [{ mixed }] = await manager.query(
        `SELECT EXISTS (SELECT 1 FROM watches
           WHERE status = 'active' AND next_due_at <= now() AND id <> ALL($1::uuid[])
             AND coalesce(reading_method, 'plain') <> ALL($2::text[])
             AND coalesce(website, page_address) <> ALL($3::text[])
             AND coalesce(reading_method, 'plain') <> $4) AS mixed`,
        [failed, broken, capped, due[0]?.method ?? null],
      );
      let sent = 0;
      const reached = new Set<ReadingMethod>();
      const unreached = new Set<ReadingMethod>();
      for (const { id, due_at, method, website } of due) {
        let paced = websites.get(website);
        if (!paced) websites.set(website, (paced = { sent: 0, start: randomStartSecond() }));
        if (paced.sent >= WEBSITE_CAP) continue;
        try {
          const delay = this.spreadDelays ? spreadDelay(paced.start, paced.sent) : undefined;
          await this.queues[method].send({ watchId: id, dueAt: due_at }, delay);
          reached.add(method);
        } catch (error) {
          failed.push(id);
          unreached.add(method);
          this.logger.warn(`Could not send the job of Watch ${id}: ${error instanceof Error ? error.message : error}`);
          // A send can take 5 seconds to fail, and the database ends a transaction left idle for 30,
          // which frees the locks and ends the run. With one method waiting that is wanted. With
          // both, the transaction is kept busy, so that the other queue still gets its jobs.
          if (mixed) await manager.query('SELECT 1');
          continue;
        }
        // The original due time plus a whole number of intervals: the first slot after now.
        await manager.query(
          `UPDATE watches SET next_due_at = next_due_at
             + make_interval(mins => $2 * (floor(extract(epoch FROM now() - next_due_at) / ($2 * 60))::int + 1))
           WHERE id = $1`,
          [id, CHECK_INTERVAL_MINUTES],
        );
        paced.sent += 1;
        sent += 1;
      }
      return { total: due.length, sent, broken: [...unreached].filter((method) => !reached.has(method)) };
    });
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BrowserCheckQueue, PlainCheckQueue, type ScheduledCheckQueue } from '../scheduled-check/check-queues.js';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';
import type { ReadingMethod } from '../watches/watch.entity.js';
import { WEBSITE_CAP, randomStartSecond, readSpreadDelays, spreadDelay } from './pacing.js';

const BATCH_SIZE = 10;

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
  // Watch to the queue of its reading method, at most 60 per website. Only one run per minute
  // proceeds. `stop` ends the run after the current batch.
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
    this.logger.log(`Run done: ${sent} job(s) sent, ${failed.length} failed${cap}`);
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

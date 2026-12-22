import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { printMetrics } from '../metrics.js';
import { JobQueues } from '../jobs/job-queues.js';
import { batchDelete, deleteInBatches, HOUSEKEEPING, type Housekeeping } from './cleanup.js';
import { WEBSITE_CAP, randomStartSecond, readLookahead, readSpreadDelays, spreadDelay } from './pacing.js';

const BATCH_SIZE = 10;
// SQS delays a message by at most this many seconds.
const MAX_DELAY_SECONDS = 900;

// Finished executions, and executions that were sent but never finished (their message was set
// aside), 7 days after they were created. One-off jobs 7 days after they were created: by then
// their execution has long finished.
const OLD_EXECUTIONS = batchDelete(
  'job_executions',
  `status NOT IN ('pending', 'retrying') AND created_at < now() - interval '7 days'`,
);
const OLD_ONE_OFF_JOBS = batchDelete('jobs', `interval_minutes IS NULL AND created_at < now() - interval '7 days'`);

interface DueExecution {
  id: string;
  attempt: number;
  due_at: string;
  queue: string;
  key: string;
  // Whole seconds until it is due, 0 if it is due already.
  wait: number;
}

// What one run has sent for each rate limit key: how many executions, and the start second of
// their delays.
type Keys = Map<string, { sent: number; start: number }>;

// Executions that this batch may take: due within the look-ahead, of an active job, on a queue this
// scheduler has and that is not broken, of a key that has not reached the cap.
const CANDIDATES = `job_executions e JOIN jobs j ON j.id = e.job_id
  WHERE e.status IN ('pending', 'retrying') AND e.scheduled_at <= now() + make_interval(secs => $1)
    AND j.status = 'active' AND e.id <> ALL($2::uuid[]) AND j.queue = ANY($3::text[])
    AND j.queue <> ALL($4::text[]) AND coalesce(j.rate_limit_key, j.id::text) <> ALL($5::text[])`;

// The scheduler (the "watcher" of a job scheduler): each minute it sends the executions that are due
// within the look-ahead to the queue of their job, each delayed until it is due. It knows nothing of
// tasks. Domain work of each run, such as clean-up, comes from the Housekeeping providers.
@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  // Whether a key's executions are spread over the minute (SCHEDULER_SPREAD_DELAYS).
  private readonly spreadDelays = readSpreadDelays(process.env);
  private readonly lookahead = readLookahead(process.env);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly queues: JobQueues,
    @Inject(HOUSEKEEPING) private readonly housekeeping: Housekeeping[],
  ) {}

  // One run: claims the current calendar minute (database time) and sends each execution due within
  // the look-ahead to the queue of its job, at most 60 per rate limit key, then cleans up. Only one
  // run per minute proceeds, and prints the metrics of the operator alarms. `stop` ends the run after
  // the current batch, without the clean-up.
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
    for (const work of this.housekeeping) await work.beforeRun?.();
    // Executions that could not be sent, and queues that are broken: they wait for the next minute.
    const failed: string[] = [];
    const broken: string[] = [];
    // Keys that reached the cap are left out of the later batches, like broken queues.
    const keys: Keys = new Map();
    const capped: string[] = [];
    let sent = 0;
    while (!stop?.aborted) {
      const batch = await this.sendBatch(failed, broken, keys, capped);
      sent += batch.sent;
      if (batch.total === 0) break;
      for (const queue of batch.broken) {
        broken.push(queue);
        this.logger.error(`No execution of a batch could be sent to the ${queue} queue, it is left out of this run`);
      }
      for (const [key, { sent: count }] of keys) {
        if (count >= WEBSITE_CAP && !capped.includes(key)) capped.push(key);
      }
    }
    const cap = capped.length > 0 ? `, websites that reached the cap of ${WEBSITE_CAP}: ${capped.join(', ')}` : '';
    let cleanup = '';
    if (!stop?.aborted) {
      const executions = await deleteInBatches(this.dataSource, this.logger, 'old executions', OLD_EXECUTIONS);
      const jobs = await deleteInBatches(this.dataSource, this.logger, 'old one-off jobs', OLD_ONE_OFF_JOBS);
      const parts = [`${executions} old execution(s)`, `${jobs} old one-off job(s)`];
      for (const work of this.housekeeping) {
        const done = await work.cleanUp?.();
        if (done) parts.push(done);
      }
      cleanup = `, deleted ${parts.join(', ')}`;
    }
    this.logger.log(`Run done: ${sent} execution(s) sent, ${failed.length} failed${cap}${cleanup}`);
  }

  // Locks up to 10 executions that nobody else holds, oldest first, and sends them one by one. Only
  // for one that was sent, in the same transaction, the status becomes queued and, for a recurring
  // job, the next execution is planned. A queue is broken when every send to it in the batch failed.
  // An execution of a key that reached the cap during the batch is not sent and keeps its time.
  private sendBatch(failed: string[], broken: string[], keys: Keys, capped: string[]) {
    return this.dataSource.transaction(async (manager) => {
      const filters = [this.lookahead, failed, this.queues.names, broken, capped];
      const due: DueExecution[] = await manager.query(
        `SELECT e.id, e.attempt, to_json(e.scheduled_at) #>> '{}' AS due_at, j.queue,
           coalesce(j.rate_limit_key, j.id::text) AS key,
           greatest(0, ceil(extract(epoch FROM e.scheduled_at - now())))::int AS wait
         FROM ${CANDIDATES}
         ORDER BY e.scheduled_at LIMIT ${BATCH_SIZE} FOR UPDATE OF e SKIP LOCKED`,
        filters,
      );
      // True when executions of another queue are waiting, in this batch or after it.
      const [{ mixed }] = await manager.query(
        `SELECT EXISTS (SELECT 1 FROM ${CANDIDATES} AND j.queue <> $6) AS mixed`,
        [...filters, due[0]?.queue ?? null],
      );
      let sent = 0;
      const reached = new Set<string>();
      const unreached = new Set<string>();
      for (const { id, attempt, queue, key, wait } of due) {
        let paced = keys.get(key);
        if (!paced) keys.set(key, (paced = { sent: 0, start: randomStartSecond() }));
        if (paced.sent >= WEBSITE_CAP) continue;
        try {
          // Never before it is due; spread over the minute when it is due now.
          const delay = Math.min(MAX_DELAY_SECONDS, this.spreadDelays ? Math.max(wait, spreadDelay(paced.start, paced.sent)) : wait);
          await this.queues.get(queue)!.send({ executionId: id, attempt }, delay || undefined);
          reached.add(queue);
        } catch (error) {
          failed.push(id);
          unreached.add(queue);
          this.logger.warn(`Could not send execution ${id}: ${error instanceof Error ? error.message : error}`);
          // A send can take 5 seconds to fail, and the database ends a transaction left idle for 30,
          // which frees the locks and ends the run. With one queue waiting that is wanted. With
          // several, the transaction is kept busy, so that the other queues still get theirs.
          if (mixed) await manager.query('SELECT 1');
          continue;
        }
        await manager.query(`UPDATE job_executions SET status = 'queued', queued_at = now() WHERE id = $1`, [id]);
        // The next one at the original time plus a whole number of intervals: the first slot after
        // now, and at least one interval later. Not if the job has another planned execution, such as
        // a retry.
        await manager.query(
          `INSERT INTO job_executions (job_id, user_id, scheduled_at)
           SELECT e.job_id, e.user_id, e.scheduled_at + make_interval(mins => j.interval_minutes
             * greatest(1, floor(extract(epoch FROM now() - e.scheduled_at) / (j.interval_minutes * 60))::int + 1))
           FROM job_executions e JOIN jobs j ON j.id = e.job_id
           WHERE e.id = $1 AND j.interval_minutes IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM job_executions o WHERE o.job_id = e.job_id AND o.status IN ('pending', 'retrying'))
           ON CONFLICT (job_id, scheduled_at) DO NOTHING`,
          [id],
        );
        paced.sent += 1;
        sent += 1;
      }
      return { total: due.length, sent, broken: [...unreached].filter((queue) => !reached.has(queue)) };
    });
  }
}

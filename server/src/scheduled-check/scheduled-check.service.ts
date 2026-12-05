import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Alert, ALERT_CHANNEL } from '../alerts/alert.entity.js';
import type { TextResult } from '../first-check/page-text.js';
import type { ReadPage } from '../first-check/read-page.js';
import { Change } from '../watches/change.entity.js';
import type { CheckResult } from '../watches/check.entity.js';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';
import type { FailureReason } from '../watches/failure-reason.js';
import { type ReadingMethod, Watch } from '../watches/watch.entity.js';
import { CHECK_RETRY_DELAYS } from './check-retry-settings.js';
import { ScheduledCheckQueue, type ScheduledCheckJob } from './check-queues.js';
import { SECOND_LOOK_DELAY } from './second-look-settings.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME = /^\d{4}-\d\d-\d\dT[0-9:.]+(Z|[+-]\d\d(:\d\d)?)$/;

function parse(body: string): ScheduledCheckJob | undefined {
  try {
    const { watchId, dueAt, secondLook } = JSON.parse(body);
    return typeof watchId === 'string' && UUID.test(watchId) && typeof dueAt === 'string' && TIME.test(dueAt) &&
      (secondLook === undefined || secondLook === true)
      ? { watchId, dueAt, secondLook }
      : undefined;
  } catch {
    return undefined;
  }
}

export const CHECK_READING = 'CHECK_READING';

// How a check worker reads pages, and so the Watches whose jobs it handles.
export interface CheckReading {
  method: ReadingMethod;
  readPage: ReadPage;
}

// Handles one job of a scheduled Check, the same way for both reading methods. A value that differs
// from the Baseline is not recorded at once: a delayed job takes a second look, so that no worker
// waits. Returns when the job is done and can be deleted: also when nothing is recorded, because the
// Watch is gone or not Active or read by the other method, or the job is late or outdated. A page
// that cannot be read, on either look, is recorded as a Failure. Throws on our own errors, so that
// the job comes back.
@Injectable()
export class ScheduledCheckService {
  private readonly logger = new Logger(ScheduledCheckService.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly queue: ScheduledCheckQueue,
    @Inject(CHECK_READING) private readonly reading: CheckReading,
    @Inject(SECOND_LOOK_DELAY) private readonly secondLookDelay: number,
    @Inject(CHECK_RETRY_DELAYS) private readonly retryDelays: number[],
  ) {}

  async handle(body: string): Promise<void> {
    const job = parse(body);
    if (!job) {
      this.logger.warn('Dropped a job that has no valid watchId, dueAt and secondLook');
      return;
    }
    const watch = await this.watches.findOneBy({ id: job.watchId });
    if (!watch || watch.status !== 'active') return;
    // A Watch never switches its method. One with none saved counts as plain.
    const method = watch.readingMethod ?? 'plain';
    if (method !== this.reading.method) {
      this.logger.warn(`Dropped a ${this.reading.method} job of Watch ${job.watchId}, which is read by ${method} reading`);
      return;
    }
    // A second look is finished however old it is.
    if (!job.secondLook && (await this.isLate(job.dueAt))) {
      this.logger.warn(`Skipped a late Check of Watch ${job.watchId}, due at ${job.dueAt}`);
      return;
    }
    const page = await this.reading.readPage(watch.pageAddress, watch.selector);
    if (!page.ok) {
      this.logger.warn(`Check of Watch ${job.watchId} could not read the page (${page.reason}): ${page.problem}`);
    }
    // An unreadable first look is a Failure at once, without a second look.
    const needsSecondLook =
      (!job.secondLook && page.ok && page.text !== watch.baseline) || (await this.record(job, page));
    // Sent outside the transaction, so that no lock is held while talking to the queue.
    if (needsSecondLook) await this.queue.send({ ...job, secondLook: true }, this.secondLookDelay);
  }

  // More than one Check interval old, by database time.
  private async isLate(dueAt: string): Promise<boolean> {
    const [{ late }] = await this.dataSource.query(`SELECT now() - $1::timestamptz > make_interval(mins => $2) AS late`, [
      dueAt,
      CHECK_INTERVAL_MINUTES,
    ]);
    return late;
  }

  // The Watch may have changed while the page was read, so it is locked and read again. The Check, the
  // "last used" due time, the failure count and what follows from the result are saved together. A job
  // that is not newer than the last one used is ignored, so that a repeated or outdated job changes
  // nothing. True if nothing was saved because a first look now differs from the Baseline and needs a
  // second look.
  private record(job: ScheduledCheckJob, page: TextResult): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      // No row: the Watch is gone or not Active. The database compares, to keep the microseconds.
      const [watch]: { baseline: string; failureCount: number; newer: boolean }[] = await manager.query(
        `SELECT baseline, failure_count AS "failureCount",
           last_used_due_at IS NULL OR $2::timestamptz > last_used_due_at AS newer
         FROM watches WHERE id = $1 AND status = 'active' FOR UPDATE`,
        [job.watchId, job.dueAt],
      );
      if (!watch?.newer) return false;
      const result = !page.ok ? 'failed' : page.text === watch.baseline ? 'unchanged' : 'changed';
      if (result === 'changed' && !job.secondLook) return true;
      if (!(await this.insertCheck(manager, job, result, page))) return false;
      // A value that was read ends the run of Failures.
      const failureCount = page.ok ? 0 : watch.failureCount + 1;
      await manager.query(`UPDATE watches SET last_used_due_at = $2::timestamptz, failure_count = $3 WHERE id = $1`, [
        job.watchId,
        job.dueAt,
        failureCount,
      ]);
      if (!page.ok) await this.applyFailure(manager, job.watchId, failureCount, page.reason);
      else if (result === 'changed') await this.applyChange(manager, job.watchId, watch.baseline, page.text);
      return false;
    });
  }

  // Raw SQL, so that the due time keeps its microseconds. A second job for the same due time adds
  // nothing. True if a row was added.
  private async insertCheck(manager: EntityManager, job: ScheduledCheckJob, result: CheckResult, page: TextResult) {
    const rows: unknown[] = await manager.query(
      `INSERT INTO checks (watch_id, due_at, result, value, failure_reason) VALUES ($1, $2::timestamptz, $3, $4, $5)
       ON CONFLICT (watch_id, due_at) DO NOTHING RETURNING id`,
      [job.watchId, job.dueAt, result, page.ok ? page.text : null, page.ok ? null : page.reason],
    );
    return rows.length > 0;
  }

  // Plans a retry, in place of the due time the scheduler set. When no wait is left, the Watch becomes
  // Broken, with its Alert.
  private async applyFailure(manager: EntityManager, watchId: string, failureCount: number, reason: FailureReason) {
    const wait = this.retryDelays[failureCount - 1];
    if (wait !== undefined) {
      await manager.query(
        `UPDATE watches SET next_due_at = clock_timestamp() + $2::int * interval '1 second' WHERE id = $1`,
        [watchId, wait],
      );
      return;
    }
    await manager.update(Watch, { id: watchId }, { status: 'broken', failureReason: reason, nextDueAt: null });
    await this.createAlert(manager, { watchId, type: 'broken' });
  }

  private async applyChange(manager: EntityManager, watchId: string, oldValue: string, newValue: string) {
    const change = await manager.insert(Change, { watchId, oldValue, newValue });
    await manager.update(Watch, { id: watchId }, { baseline: newValue, observedValue: newValue });
    await this.createAlert(manager, { watchId, type: 'change', changeId: change.identifiers[0].id });
  }

  private async createAlert(manager: EntityManager, alert: Pick<Alert, 'watchId' | 'type'> & Partial<Pick<Alert, 'changeId'>>) {
    await manager.insert(Alert, alert);
    // Delivered only when the transaction commits.
    await manager.query(`NOTIFY ${ALERT_CHANNEL}`);
  }
}

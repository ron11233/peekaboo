import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Alert, ALERT_CHANNEL } from '../alerts/alert.entity.js';
import { readPagePlain } from '../first-check/read-page.js';
import { Change } from '../watches/change.entity.js';
import type { CheckResult } from '../watches/check.entity.js';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';
import { Watch } from '../watches/watch.entity.js';
import { PlainCheckQueue, type PlainCheckJob } from './plain-check-queue.js';
import { SECOND_LOOK_DELAY } from './second-look-settings.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME = /^\d{4}-\d\d-\d\dT[0-9:.]+(Z|[+-]\d\d(:\d\d)?)$/;

function parse(body: string): PlainCheckJob | undefined {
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

// Handles one plain-check job. A value that differs from the Baseline is not recorded at once: a
// delayed job takes a second look, so that no worker waits. Returns when the job is done and can be
// deleted: also when nothing is recorded, because the Watch is gone or not Active, the job is late or
// outdated, or the page cannot be read. Throws on our own errors, so that the job comes back.
@Injectable()
export class PlainCheckService {
  private readonly logger = new Logger(PlainCheckService.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly queue: PlainCheckQueue,
    @Inject(SECOND_LOOK_DELAY) private readonly secondLookDelay: number,
  ) {}

  async handle(body: string): Promise<void> {
    const job = parse(body);
    if (!job) {
      this.logger.warn('Dropped a job that has no valid watchId, dueAt and secondLook');
      return;
    }
    const watch = await this.watches.findOneBy({ id: job.watchId });
    if (!watch || watch.status !== 'active') return;
    // A second look is finished however old it is.
    if (!job.secondLook && (await this.isLate(job.dueAt))) {
      this.logger.warn(`Skipped a late Check of Watch ${job.watchId}, due at ${job.dueAt}`);
      return;
    }
    const page = await readPagePlain(watch.pageAddress, watch.selector);
    if (!page.ok) {
      this.logger.warn(`Check of Watch ${job.watchId} could not read the page (${page.reason}): ${page.problem}`);
      return;
    }
    const needsSecondLook =
      (!job.secondLook && page.text !== watch.baseline) || (await this.record(job, page.text));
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
  // "last used" due time, the Change, its Alert and the new Baseline are saved together. A job that is not newer
  // than the last one used is ignored, so that a repeated or outdated job changes nothing. True if
  // nothing was saved because a first look now differs from the Baseline and needs a second look.
  private record(job: PlainCheckJob, value: string): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      // No row: the Watch is gone or not Active. The database compares, to keep the microseconds.
      const [watch]: { baseline: string; newer: boolean }[] = await manager.query(
        `SELECT baseline, last_used_due_at IS NULL OR $2::timestamptz > last_used_due_at AS newer
         FROM watches WHERE id = $1 AND status = 'active' FOR UPDATE`,
        [job.watchId, job.dueAt],
      );
      if (!watch?.newer) return false;
      const result = value === watch.baseline ? 'unchanged' : 'changed';
      if (result === 'changed' && !job.secondLook) return true;
      if (!(await this.insertCheck(manager, job, result, value))) return false;
      await manager.query(`UPDATE watches SET last_used_due_at = $2::timestamptz WHERE id = $1`, [job.watchId, job.dueAt]);
      if (result === 'changed') {
        const change = await manager.insert(Change, { watchId: job.watchId, oldValue: watch.baseline, newValue: value });
        await manager.update(Watch, { id: job.watchId }, { baseline: value, observedValue: value });
        await manager.insert(Alert, { watchId: job.watchId, type: 'change', changeId: change.identifiers[0].id });
        // Delivered only when the transaction commits.
        await manager.query(`NOTIFY ${ALERT_CHANNEL}`);
      }
      return false;
    });
  }

  // Raw SQL, so that the due time keeps its microseconds. A second job for the same due time adds
  // nothing. True if a row was added.
  private async insertCheck(manager: EntityManager, job: PlainCheckJob, result: CheckResult, value: string) {
    const rows: unknown[] = await manager.query(
      `INSERT INTO checks (watch_id, due_at, result, value) VALUES ($1, $2::timestamptz, $3, $4)
       ON CONFLICT (watch_id, due_at) DO NOTHING RETURNING id`,
      [job.watchId, job.dueAt, result, value],
    );
    return rows.length > 0;
  }
}

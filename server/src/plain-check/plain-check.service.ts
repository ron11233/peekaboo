import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { readPagePlain } from '../first-check/read-page.js';
import { Change } from '../watches/change.entity.js';
import type { CheckResult } from '../watches/check.entity.js';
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
// deleted: also when nothing is recorded, because the Watch is gone or not Active, or the page cannot
// be read. Throws on our own errors, so that the job comes back.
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
    const page = await readPagePlain(watch.pageAddress, watch.selector);
    if (!page.ok) {
      this.logger.warn(`Check of Watch ${job.watchId} could not read the page (${page.reason}): ${page.problem}`);
      return;
    }
    if (job.secondLook) {
      await this.recordSecondLook(job, page.text);
    } else if (page.text === watch.baseline) {
      await this.insertCheck(this.dataSource.manager, job, 'unchanged', page.text);
    } else {
      await this.queue.send({ ...job, secondLook: true }, this.secondLookDelay);
    }
  }

  // The Watch may have changed while the page was read, so it is locked and read again. The Check, the
  // Change and the new Baseline are saved together. Only a new Check can bring a Change, so that a job
  // delivered twice changes nothing.
  private recordSecondLook(job: PlainCheckJob, value: string): Promise<void> {
    return this.dataSource.transaction(async (manager) => {
      const watch = await manager.findOne(Watch, { where: { id: job.watchId }, lock: { mode: 'pessimistic_write' } });
      if (!watch || watch.status !== 'active') return;
      const result = value === watch.baseline ? 'unchanged' : 'changed';
      const added = await this.insertCheck(manager, job, result, value);
      if (!added || result === 'unchanged') return;
      // An Active Watch always has a Baseline.
      await manager.insert(Change, { watchId: watch.id, oldValue: watch.baseline!, newValue: value });
      await manager.update(Watch, { id: watch.id }, { baseline: value, observedValue: value });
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

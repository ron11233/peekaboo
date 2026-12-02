import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { readPagePlain } from '../first-check/read-page.js';
import { Watch } from '../watches/watch.entity.js';
import type { PlainCheckJob } from './plain-check-queue.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME = /^\d{4}-\d\d-\d\dT[0-9:.]+(Z|[+-]\d\d(:\d\d)?)$/;

function parse(body: string): PlainCheckJob | undefined {
  try {
    const { watchId, dueAt } = JSON.parse(body);
    return typeof watchId === 'string' && UUID.test(watchId) && typeof dueAt === 'string' && TIME.test(dueAt)
      ? { watchId, dueAt }
      : undefined;
  } catch {
    return undefined;
  }
}

// Handles one plain-check job. Returns when the job is done and can be deleted: also when nothing is
// recorded, because the Watch is gone or not Active, the page cannot be read, or its value differs
// from the Baseline (a later ticket handles that). Throws on our own errors, so that the job comes back.
@Injectable()
export class PlainCheckService {
  private readonly logger = new Logger(PlainCheckService.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async handle(body: string): Promise<void> {
    const job = parse(body);
    if (!job) {
      this.logger.warn('Dropped a job that has no valid watchId and dueAt');
      return;
    }
    const watch = await this.watches.findOneBy({ id: job.watchId });
    if (!watch || watch.status !== 'active') return;
    const page = await readPagePlain(watch.pageAddress, watch.selector);
    if (!page.ok) {
      this.logger.warn(`Check of Watch ${job.watchId} could not read the page (${page.reason}): ${page.problem}`);
      return;
    }
    if (page.text !== watch.baseline) {
      this.logger.warn(`Check of Watch ${job.watchId} found a value that differs from the Baseline`);
      return;
    }
    // Raw SQL, so that the due time keeps its microseconds. A second job for the same due time adds nothing.
    await this.dataSource.query(
      `INSERT INTO checks (watch_id, due_at, result, value) VALUES ($1, $2::timestamptz, 'unchanged', $3)
       ON CONFLICT (watch_id, due_at) DO NOTHING`,
      [job.watchId, job.dueAt, page.text],
    );
  }
}

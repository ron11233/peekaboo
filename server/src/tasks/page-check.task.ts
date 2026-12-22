import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { EntityManager, Repository } from 'typeorm';
import { Alert, ALERT_CHANNEL } from '../alerts/alert.entity.js';
import type { TextResult } from '../first-check/page-text.js';
import type { ReadPage } from '../first-check/read-page.js';
import type { ExecutionContext, Outcome, TaskHandler } from '../jobs/task.js';
import { Change } from '../watches/change.entity.js';
import type { CheckResult } from '../watches/check.entity.js';
import type { FailureReason } from '../watches/failure-reason.js';
import { Watch } from '../watches/watch.entity.js';
import { CHECK_RETRY_DELAYS } from './check-retry-settings.js';
import { SECOND_LOOK_DELAY } from './second-look-settings.js';
import { PAGE_CHECK_TASK, watchIdOf } from './task-ids.js';

// How a pool of check workers reads pages: plain requests or a browser.
export const PAGE_READER = 'PAGE_READER';

type CheckFound = { watchId?: string; page?: TextResult };

// A scheduled Check of an Active Watch, the same for both reading methods. A value that differs from
// the Baseline is not recorded at once: the execution asks for a second look, a later step, so that
// no worker waits. A page that cannot be read, on either look, is a Failure: the execution is retried
// after the next wait, and after the last attempt the Watch becomes Broken.
@Injectable()
export class PageCheckTask implements TaskHandler<CheckFound> {
  readonly taskId = PAGE_CHECK_TASK;
  private readonly logger = new Logger(PageCheckTask.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    @Inject(PAGE_READER) private readonly readPage: ReadPage,
    @Inject(SECOND_LOOK_DELAY) private readonly secondLookDelay: number,
    @Inject(CHECK_RETRY_DELAYS) readonly retryDelays: number[],
  ) {}

  async execute({ params, executionId }: ExecutionContext): Promise<CheckFound> {
    const watchId = watchIdOf(params);
    if (!watchId) return {};
    const watch = await this.watches.findOneBy({ id: watchId });
    if (!watch || watch.status !== 'active') return {};
    const page = await this.readPage(watch.pageAddress, watch.selector);
    if (!page.ok) {
      this.logger.warn(`Check of Watch ${watchId} (execution ${executionId}) could not read the page (${page.reason}): ${page.problem}`);
    }
    return { watchId, page };
  }

  // The Watch is locked and read again, because it may have changed while the page was read. The
  // Check and what follows from it are saved with the execution's new status.
  async complete(manager: EntityManager, context: ExecutionContext, { watchId, page }: CheckFound): Promise<Outcome> {
    // No Watch, or not Active: the job has nothing left to do.
    if (!watchId || !page) return { status: 'cancelled' };
    const [watch]: { baseline: string }[] = await manager.query(
      `SELECT baseline FROM watches WHERE id = $1 AND status = 'active' FOR UPDATE`,
      [watchId],
    );
    if (!watch) return { status: 'cancelled' };
    const result: CheckResult = !page.ok ? 'failed' : page.text === watch.baseline ? 'unchanged' : 'changed';
    // An unreadable first look is a Failure at once, without a second look.
    if (result === 'changed' && context.step === 1) return { status: 'continue', delaySeconds: this.secondLookDelay };
    // A second Check for the same due time adds nothing.
    if (!(await this.insertCheck(manager, watchId, context.scheduledAt, result, page))) return { status: 'skipped' };
    if (!page.ok) return { status: 'failed', error: page.reason };
    if (result === 'changed') await this.applyChange(manager, watchId, watch.baseline, page.text);
    return { status: 'succeeded' };
  }

  // No attempt is left: the Watch becomes Broken, with its Alert.
  async onFailedForGood(manager: EntityManager, { params }: ExecutionContext, error: string): Promise<void> {
    const watchId = watchIdOf(params)!;
    await manager.update(Watch, { id: watchId }, { status: 'broken', failureReason: error as FailureReason });
    await this.createAlert(manager, { watchId, type: 'broken' });
  }

  // Raw SQL, so that the due time keeps its microseconds. True if a row was added.
  private async insertCheck(manager: EntityManager, watchId: string, dueAt: string, result: CheckResult, page: TextResult) {
    const rows: unknown[] = await manager.query(
      `INSERT INTO checks (watch_id, due_at, result, value, failure_reason) VALUES ($1, $2::timestamptz, $3, $4, $5)
       ON CONFLICT (watch_id, due_at) DO NOTHING RETURNING id`,
      [watchId, dueAt, result, page.ok ? page.text : null, page.ok ? null : page.reason],
    );
    return rows.length > 0;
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

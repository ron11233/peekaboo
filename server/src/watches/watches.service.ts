import { HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { JobsService } from '../jobs/jobs.service.js';
import { FIRST_CHECK_TASK, PAGE_CHECK_TASK } from '../tasks/task-ids.js';
import { CHECK_INTERVAL_MINUTES } from './check-interval.js';
import { CREATION_WINDOW_MINUTES, MAX_COUNTING_WATCHES, MAX_CREATIONS_PER_WINDOW } from './creation-limits.js';
import { WatchCreation } from './watch-creation.entity.js';
import { Watch } from './watch.entity.js';

type WatchView = Pick<Watch, 'id' | 'status' | 'observedValue' | 'failureReason'>;

export interface NewWatch {
  pageAddress: string;
  selector: string;
  alternativeSelectors: string[];
}

export interface LastChange {
  oldValue: string;
  newValue: string;
  at: Date;
}

export type ConfirmResult =
  | { outcome: 'confirmed'; watch: WatchView }
  | { outcome: 'not-found' | 'broken' | 'no-value' };

const refusal = (reason: string, message: string) =>
  new HttpException({ reason, message }, HttpStatus.TOO_MANY_REQUESTS);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class WatchesService {
  private readonly logger = new Logger(WatchesService.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    private readonly jobs: JobsService,
    private readonly dataSource: DataSource,
  ) {}

  // Checks the limits and inserts the Watch, its log row and its first-check job in one transaction.
  // The User's row is locked, so that simultaneous requests of one User are checked one after the
  // other. The first-check execution is due now, and is sent by `create`, not by the scheduler.
  private createWithinLimits(userId: string, input: NewWatch): Promise<{ id: string; executionId: string }> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
      await manager.query(
        `DELETE FROM watch_creations WHERE user_id = $1 AND created_at <= now() - make_interval(mins => $2)`,
        [userId, CREATION_WINDOW_MINUTES],
      );
      const [{ recent }] = await manager.query(`SELECT count(*)::int AS recent FROM watch_creations WHERE user_id = $1`, [userId]);
      if (recent >= MAX_CREATIONS_PER_WINDOW) {
        throw refusal('creation_rate_limited', `You can create at most ${MAX_CREATIONS_PER_WINDOW} Watches per hour. Try again later.`);
      }
      const [{ counting }] = await manager.query(
        `SELECT count(*)::int AS counting FROM watches WHERE user_id = $1 AND status IN ('pending', 'active')`,
        [userId],
      );
      if (counting >= MAX_COUNTING_WATCHES) {
        throw refusal('watch_limit_reached', `You can have at most ${MAX_COUNTING_WATCHES} Pending or Active Watches. Delete one first.`);
      }
      const { id } = await manager.save(manager.create(Watch, { ...input, userId, website: new URL(input.pageAddress).hostname }));
      await manager.insert(WatchCreation, { userId, watchId: id });
      const { executionId } = await this.jobs.create(
        manager,
        { taskId: FIRST_CHECK_TASK, userId, params: { watchId: id }, queue: 'first-check' },
        { now: true },
      );
      return { id, executionId };
    });
  }

  async create(userId: string, input: NewWatch): Promise<{ id: string }> {
    const { id, executionId } = await this.createWithinLimits(userId, input);
    // Only after the Watch is saved, so that the worker always finds it. Without a first Check the
    // Watch could never get a value or a reason, so it is removed, with its job, and the User creates
    // it again. A send that timed out may still have arrived: the worker drops a message whose
    // execution is gone.
    try {
      await this.jobs.dispatch('first-check', executionId);
    } catch (error) {
      this.logger.error(`Could not queue the first Check of Watch ${id}: ${error instanceof Error ? error.message : error}`);
      try {
        // The failed attempt is not charged: the log row goes with the Watch.
        await this.dataSource.transaction(async (manager) => {
          await manager.delete(WatchCreation, { watchId: id });
          await this.jobs.deleteWhere(manager, { watchId: id });
          await manager.delete(Watch, { id });
        });
      } catch (deleteError) {
        // The answer is the same; the clean-up of old Pending Watches removes it later.
        this.logger.error(`Could not remove Watch ${id}, it stays Pending: ${deleteError instanceof Error ? deleteError.message : deleteError}`);
      }
      throw new InternalServerErrorException({
        reason: 'first_check_not_queued',
        message: 'The first Check could not be queued. Try again.',
      });
    }
    return { id };
  }

  // Only the User's own Watch: another User's Watch is the same as no Watch.
  async find(userId: string, id: string): Promise<Watch | null> {
    // PostgreSQL would fail on text that is not a UUID.
    if (!UUID.test(id)) return null;
    return this.watches.findOneBy({ id, userId });
  }

  // The User's Watches, newest first, each with its newest Change. One query for all the Changes.
  async list(userId: string): Promise<(Watch & { lastChange: LastChange | null })[]> {
    const watches = await this.watches.find({ where: { userId }, order: { createdAt: 'DESC' } });
    const changes: (LastChange & { watchId: string })[] = await this.dataSource.query(
      `SELECT DISTINCT ON (watch_id) watch_id AS "watchId", old_value AS "oldValue", new_value AS "newValue",
         created_at AS "at"
       FROM changes WHERE watch_id = ANY($1::uuid[]) ORDER BY watch_id, created_at DESC`,
      [watches.map((watch) => watch.id)],
    );
    const lastChanges = new Map(changes.map(({ watchId, ...change }) => [watchId, change]));
    return watches.map((watch) => Object.assign(watch, { lastChange: lastChanges.get(watch.id) ?? null }));
  }

  // The Watch's jobs and the Watch, in one transaction. The jobs go first, because a worker locks a
  // job before its Watch. Only the User's own Watch: the jobs are found through it. A repeat or a race
  // deletes at most once. True if the Watch was deleted.
  async remove(userId: string, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return this.dataSource.transaction(async (manager) => {
      const [owned] = await manager.query(`SELECT 1 FROM watches WHERE id = $1 AND user_id = $2`, [id, userId]);
      if (!owned) return false;
      await this.jobs.deleteWhere(manager, { watchId: id });
      const result = await manager.delete(Watch, { id, userId });
      return (result.affected ?? 0) > 0;
    });
  }

  // Makes the observed value the Baseline and the Watch Active, and creates its page-check job, which
  // runs every Check interval, with its first execution at a random point within the next interval.
  // The job goes to the queue of the Watch's reading method, and is paced with its website.
  // Confirming an Active Watch changes nothing. One conditional update, so a double click or a retry
  // cannot confirm twice.
  async confirm(userId: string, id: string): Promise<ConfirmResult> {
    if (!UUID.test(id)) return { outcome: 'not-found' };
    const confirmed = await this.dataSource.transaction(async (manager) => {
      const changed = await manager
        .createQueryBuilder()
        .update(Watch)
        .set({ status: 'active', baseline: () => 'observed_value', confirmedAt: () => 'now()' })
        .where(`id = :id AND user_id = :userId AND status = 'pending' AND observed_value IS NOT NULL`, { id, userId })
        .returning(['id', 'status', 'observedValue', 'failureReason', 'readingMethod', 'website', 'pageAddress'])
        .execute();
      const row = changed.raw[0];
      if (!row) return undefined;
      await this.jobs.create(
        manager,
        {
          taskId: PAGE_CHECK_TASK,
          userId,
          params: { watchId: id },
          intervalMinutes: CHECK_INTERVAL_MINUTES,
          // A Watch with no method saved counts as plain, one with no website as a website of its address.
          queue: row.reading_method === 'browser' ? 'browser-check' : 'plain-check',
          rateLimitKey: row.website ?? row.page_address,
        },
        { withinMinutes: CHECK_INTERVAL_MINUTES },
      );
      return toConfirmed(row);
    });
    if (confirmed) return { outcome: 'confirmed', watch: confirmed };

    const watch = await this.watches.findOneBy({ id, userId });
    if (!watch) return { outcome: 'not-found' };
    if (watch.status === 'active') return { outcome: 'confirmed', watch: toView(watch) };
    return { outcome: watch.status === 'broken' ? 'broken' : 'no-value' };
  }
}

function toView(watch: WatchView): WatchView {
  return { id: watch.id, status: watch.status, observedValue: watch.observedValue, failureReason: watch.failureReason };
}

function toConfirmed(row: { id: string; status: Watch['status']; observed_value: string; failure_reason: Watch['failureReason'] }) {
  return toView({ id: row.id, status: row.status, observedValue: row.observed_value, failureReason: row.failure_reason });
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { hostname } from 'node:os';
import { DataSource, EntityManager } from 'typeorm';
import { parseJobMessage } from './job-message.js';
import { JobQueue, JobQueues, type QueueName } from './job-queues.js';
import { type ExecutionContext, type Outcome, TASK_HANDLERS, type TaskHandler } from './task.js';

export const WORKER_QUEUE = 'WORKER_QUEUE';

interface ExecutionRow {
  status: string;
  attempt: number;
  jobId: string;
  userId: string;
  scheduledAt: string;
  taskId: string;
  params: Record<string, unknown>;
  queue: string;
  oneOff: boolean;
  jobStatus: string;
  // Older than one interval of its recurring job.
  late: boolean;
  // Not newer than the last execution of the job whose result was recorded.
  outdated: boolean;
}

// Compared by the database, to keep the microseconds.
const OUTDATED = `coalesce(e.scheduled_at <= j.last_run_at, false) AS outdated`;

// Runs one message of the worker's queue: finds the execution, its job and the task's handler, runs
// the handler and saves the outcome. Returns when the message can be deleted: also when it is a
// duplicate, outdated or late, or its job is gone. Throws on our own errors, so that the message comes
// back, after the visibility timeout, and goes to the dead-letter queue after the last delivery.
@Injectable()
export class JobWorkerService {
  private readonly logger = new Logger(JobWorkerService.name);
  private readonly handlers: Map<string, TaskHandler>;
  private readonly queue: JobQueue;
  private readonly workerId = `${hostname()}:${process.pid}`;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    queues: JobQueues,
    @Inject(WORKER_QUEUE) queueName: QueueName,
    @Inject(TASK_HANDLERS) handlers: TaskHandler[],
  ) {
    this.handlers = new Map(handlers.map((handler) => [handler.taskId, handler]));
    const queue = queues.get(queueName);
    if (!queue) throw new Error(`No ${queueName} queue`);
    this.queue = queue;
  }

  async handle(body: string): Promise<void> {
    const message = parseJobMessage(body);
    if (!message) {
      this.logger.warn('Dropped a message that has no valid executionId, attempt and step');
      return;
    }
    const { executionId, attempt, step } = message;
    // The scheduler sends before it commits, so a fast worker could still see the execution as
    // planned and drop the message as handled. Locking it waits for the scheduler's transaction, then
    // reads what it committed: queued, or still planned if the send failed and was rolled back.
    const [row]: ExecutionRow[] = await this.dataSource.query(
      `SELECT e.status, e.attempt, ${OUTDATED}, e.job_id AS "jobId", e.user_id AS "userId", to_json(e.scheduled_at) #>> '{}' AS "scheduledAt",
         j.task_id AS "taskId", j.params, j.queue, j.interval_minutes IS NULL AS "oneOff", j.status AS "jobStatus",
         j.interval_minutes IS NOT NULL AND now() - e.scheduled_at > make_interval(mins => j.interval_minutes) AS late
       FROM job_executions e JOIN jobs j ON j.id = e.job_id WHERE e.id = $1
       FOR SHARE OF e`,
      [executionId],
    );
    // Gone with its job, finished, or the message of an older attempt.
    if (!row || !isTaken(row, attempt)) return;
    if (row.queue !== this.queue.name) {
      this.logger.warn(`Dropped execution ${executionId}, whose job runs on the ${row.queue} queue`);
      await this.finish(this.dataSource.manager, executionId, 'skipped');
      return;
    }
    // A job that is done, or failed for good, runs nothing more.
    if (row.jobStatus !== 'active') {
      this.logger.warn(`Dropped execution ${executionId} of job ${row.jobId}, which is ${row.jobStatus}`);
      await this.finish(this.dataSource.manager, executionId, 'skipped');
      return;
    }
    const handler = this.handlers.get(row.taskId);
    // Our own error: a job of a task this pool does not run.
    if (!handler) throw new Error(`No handler for task ${row.taskId} on the ${this.queue.name} queue`);
    // A later step finishes however old it is.
    if (step === 1 && (row.late || row.outdated)) {
      this.logger.warn(`Skipped ${row.late ? 'a late' : 'an outdated'} execution ${executionId} of job ${row.jobId}, due at ${row.scheduledAt}`);
      await this.finish(this.dataSource.manager, executionId, 'skipped');
      return;
    }
    await this.dataSource.query(
      `UPDATE job_executions SET status = 'running', started_at = now(), worker_id = $3
       WHERE id = $1 AND attempt = $2 AND status IN ('queued', 'running')`,
      [executionId, attempt, this.workerId],
    );
    const context: ExecutionContext = {
      executionId, jobId: row.jobId, userId: row.userId, params: row.params, scheduledAt: row.scheduledAt, attempt, step,
    };
    const result = await handler.execute(context);
    const delay = await this.complete(handler, context, row.oneOff, result);
    // Sent outside the transaction, so that no lock is held while talking to the queue.
    if (delay !== undefined) await this.queue.send({ executionId, attempt, step: step + 1 }, delay);
  }

  // The job row is locked first, so that the executions of one job are completed one at a time, and
  // always before what the task locks. The execution may have changed while the task ran, so it is
  // read again. Returns the delay of a next step, if the task asked for one.
  private complete(handler: TaskHandler, context: ExecutionContext, oneOff: boolean, result: unknown): Promise<number | undefined> {
    return this.dataSource.transaction(async (manager) => {
      const [job] = await manager.query(`SELECT 1 FROM jobs WHERE id = $1 FOR NO KEY UPDATE`, [context.jobId]);
      if (!job) return undefined;
      const [row]: Pick<ExecutionRow, 'status' | 'attempt' | 'outdated'>[] = await manager.query(
        `SELECT e.status, e.attempt, ${OUTDATED} FROM job_executions e JOIN jobs j ON j.id = e.job_id
         WHERE e.id = $1 FOR UPDATE OF e`,
        [context.executionId],
      );
      if (!row || !isTaken(row, context.attempt)) return undefined;
      if (row.outdated) {
        await this.finish(manager, context.executionId, 'skipped');
        return undefined;
      }
      const outcome: Outcome = await handler.complete(manager, context, result);
      switch (outcome.status) {
        case 'continue':
          return outcome.delaySeconds;
        case 'succeeded':
          await this.recordRun(manager, context);
          await this.finish(manager, context.executionId, 'succeeded');
          if (oneOff) await manager.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [context.jobId]);
          return undefined;
        case 'skipped':
          await this.finish(manager, context.executionId, 'skipped');
          return undefined;
        case 'cancelled':
          await manager.query(`DELETE FROM jobs WHERE id = $1`, [context.jobId]);
          return undefined;
        case 'failed':
          await this.recordRun(manager, context);
          await this.fail(manager, handler, context, outcome.error);
          return undefined;
      }
    });
  }

  // The execution's result was recorded: older executions of the job are outdated from now on.
  private async recordRun(manager: EntityManager, { jobId, scheduledAt }: ExecutionContext) {
    await manager.query(`UPDATE jobs SET last_run_at = $2::timestamptz WHERE id = $1`, [jobId, scheduledAt]);
  }

  // Plans the next attempt in place of the job's planned execution, or, after the last attempt, fails
  // the job.
  private async fail(manager: EntityManager, handler: TaskHandler, context: ExecutionContext, error: string) {
    const { executionId, jobId, attempt } = context;
    await manager.query(`DELETE FROM job_executions WHERE job_id = $1 AND id <> $2 AND status = 'pending'`, [jobId, executionId]);
    const wait = handler.retryDelays[attempt - 1];
    if (wait !== undefined) {
      await manager.query(
        `UPDATE job_executions SET status = 'retrying', attempt = attempt + 1, error = $2,
           scheduled_at = clock_timestamp() + $3::int * interval '1 second'
         WHERE id = $1`,
        [executionId, error, wait],
      );
      return;
    }
    await this.finish(manager, executionId, 'failed', error);
    await manager.query(`UPDATE jobs SET status = 'failed' WHERE id = $1`, [jobId]);
    await handler.onFailedForGood?.(manager, context, error);
  }

  private async finish(manager: EntityManager, executionId: string, status: 'succeeded' | 'failed' | 'skipped', error: string | null = null) {
    await manager.query(`UPDATE job_executions SET status = $2, error = $3, finished_at = now() WHERE id = $1`, [
      executionId,
      status,
      error,
    ]);
  }
}

// Sent and not finished, and the message is of its current attempt.
const isTaken = (row: { status: string; attempt: number }, attempt: number) =>
  (row.status === 'queued' || row.status === 'running') && row.attempt === attempt;

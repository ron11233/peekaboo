import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { JobQueues, type QueueName } from './job-queues.js';

export interface NewJob {
  taskId: string;
  userId: string;
  params: Record<string, unknown>;
  // Null or left out: the job runs once.
  intervalMinutes?: number | null;
  queue: QueueName;
  rateLimitKey?: string | null;
}

// When the first execution is due: now, sent at once by `dispatch` (not by the scheduler), or at a
// random point within the next so many minutes, which spreads new jobs over their interval.
export type FirstExecution = { now: true } | { withinMinutes: number };

// The Jobs Service: creates jobs with their first execution, and deletes them. Each method takes the
// caller's transaction, so that a job is saved together with what it is for.
@Injectable()
export class JobsService {
  constructor(private readonly queues: JobQueues) {}

  async create(manager: EntityManager, job: NewJob, first: FirstExecution): Promise<{ jobId: string; executionId: string }> {
    const [{ id: jobId }] = await manager.query(
      `INSERT INTO jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6) RETURNING id`,
      [job.taskId, job.userId, JSON.stringify(job.params), job.intervalMinutes ?? null, job.queue, job.rateLimitKey ?? null],
    );
    // The time comes from the database, as the scheduler's does.
    const [{ id: executionId }] =
      'now' in first
        ? await manager.query(
            `INSERT INTO job_executions (job_id, user_id, scheduled_at, status, queued_at)
             VALUES ($1, $2, now(), 'queued', now()) RETURNING id`,
            [jobId, job.userId],
          )
        : await manager.query(
            `INSERT INTO job_executions (job_id, user_id, scheduled_at)
             VALUES ($1, $2, now() + random() * make_interval(mins => $3)) RETURNING id`,
            [jobId, job.userId, first.withinMinutes],
          );
    return { jobId, executionId };
  }

  // Sends the first attempt of an execution created with `{ now: true }`, after its transaction has
  // committed, so that the worker always finds it. Throws if the queue cannot be reached.
  async dispatch(queue: QueueName, executionId: string): Promise<void> {
    const target = this.queues.get(queue);
    if (!target) throw new Error(`This process has no ${queue} queue`);
    await target.send({ executionId, attempt: 1 });
  }

  // Deletes the jobs whose params contain these, with their executions. A message already sent then
  // finds no execution and is dropped.
  async deleteWhere(manager: EntityManager, params: Record<string, unknown>): Promise<void> {
    await manager.query(`DELETE FROM jobs WHERE params @> $1::jsonb`, [JSON.stringify(params)]);
  }
}

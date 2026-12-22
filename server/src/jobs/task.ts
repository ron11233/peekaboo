import type { EntityManager } from 'typeorm';

// What a task handler is told about the execution it runs.
export interface ExecutionContext {
  executionId: string;
  jobId: string;
  userId: string;
  params: Record<string, unknown>;
  // The due time, as the database writes it, with microseconds.
  scheduledAt: string;
  attempt: number;
  step: number;
}

// What became of an execution, decided by its task in the execution's transaction.
export type Outcome =
  // Done. A one-off job is then done too.
  | { status: 'succeeded' }
  // Failed in a way that a later attempt may not: retried after the task's next retry delay, and
  // after the last one the job fails.
  | { status: 'failed'; error: string }
  // The same attempt runs its next step after a delay.
  | { status: 'continue'; delaySeconds: number }
  // Nothing was done and nothing will be: the job is deleted (what it works on is gone).
  | { status: 'cancelled' }
  // Nothing was done this time, the job goes on.
  | { status: 'skipped' };

// One kind of task. `execute` does the slow part, outside any transaction and without locks; it
// throws on our own errors, so that the message comes back. `complete` saves what it found, in the
// same transaction as the execution's new status.
export interface TaskHandler<Result = unknown> {
  readonly taskId: string;
  // The waits, in seconds, before the 2nd, 3rd, … attempt. An execution has one attempt more than
  // there are waits.
  readonly retryDelays: number[];
  execute(context: ExecutionContext): Promise<Result>;
  complete(manager: EntityManager, context: ExecutionContext, result: Result): Promise<Outcome>;
  // After the last attempt failed, in the same transaction.
  onFailedForGood?(manager: EntityManager, context: ExecutionContext, error: string): Promise<void>;
}

// The handlers of the tasks that one pool of workers runs.
export const TASK_HANDLERS = 'TASK_HANDLERS';

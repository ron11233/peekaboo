import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { Job } from './job.entity.js';

// pending: planned, not yet sent. queued: sent to its queue. running: a worker has taken it.
// retrying: failed, planned again for a later attempt. succeeded, failed: finished. skipped: never
// run, because it was late or outdated.
export const EXECUTION_STATUSES = ['pending', 'queued', 'running', 'retrying', 'succeeded', 'failed', 'skipped'] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

// One run of a job at one time. A recurring job has one planned execution at a time: the scheduler
// adds the next one when it sends the current one. Times are written with SQL, so that they keep
// their microseconds.
@Entity('job_executions')
@Unique(['jobId', 'scheduledAt'])
// The scheduler looks for executions that are due soon. In a key-value store this would be a time
// bucket as partition key; in PostgreSQL a partial index does the same.
@Index('IDX_job_executions_due', ['scheduledAt'], { where: `"status" IN ('pending', 'retrying')` })
// The scheduler deletes finished executions after 7 days.
@Index('IDX_job_executions_created_at', ['createdAt'])
@Check(`"status" IN (${EXECUTION_STATUSES.map((status) => `'${status}'`).join(', ')})`)
@Check(`"attempt" >= 1`)
export class JobExecution {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index()
  @Column({ name: 'job_id', type: 'uuid' })
  jobId!: string;

  @ManyToOne(() => Job, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'job_id' })
  job?: Job;

  // The job's user, so that one user's executions can be listed without the jobs.
  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  // When it is due. A retry moves it to the time of the next attempt.
  @Column({ name: 'scheduled_at', type: 'timestamptz' })
  scheduledAt!: Date;

  @Column({ type: 'text', default: 'pending' })
  status!: ExecutionStatus;

  // 1 for the first attempt, one more for each retry.
  @Column({ type: 'integer', default: 1 })
  attempt!: number;

  // The worker that took it last.
  @Column({ name: 'worker_id', type: 'text', nullable: true })
  workerId!: string | null;

  // Why the last attempt failed.
  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ name: 'queued_at', type: 'timestamptz', nullable: true })
  queuedAt!: Date | null;

  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt!: Date | null;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

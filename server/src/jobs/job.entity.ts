import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { User } from '../users/user.entity.js';

// `active` while executions are planned, `done` once a one-off job has succeeded, `failed` once an
// execution used up its retries.
export type JobStatus = 'active' | 'done' | 'failed';

// What to run and when: one row per job definition, whatever its task. The job scheduler knows
// nothing of the task itself; the worker looks its handler up by `taskId`.
@Entity('jobs')
// Jobs are found by what their params point at, for example every job of one Watch.
@Index('IDX_jobs_params', { synchronize: false })
@Check(`"status" IN ('active', 'done', 'failed')`)
@Check(`"interval_minutes" IS NULL OR "interval_minutes" > 0`)
export class Job {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  // The task type, for example `page-check`.
  @Column({ name: 'task_id', type: 'text' })
  taskId!: string;

  @Index()
  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  // What the task needs, for example `{"watchId": "..."}`.
  @Column({ type: 'jsonb', default: {} })
  params!: Record<string, unknown>;

  // The schedule: an execution every so many minutes, or null for a job that runs once.
  @Column({ name: 'interval_minutes', type: 'integer', nullable: true })
  intervalMinutes!: number | null;

  // The queue, and so the pool of workers, that runs its executions.
  @Column({ type: 'text' })
  queue!: string;

  // Executions with the same key are paced together by the scheduler (the website of a page).
  @Column({ name: 'rate_limit_key', type: 'text', nullable: true })
  rateLimitKey!: string | null;

  @Column({ type: 'text', default: 'active' })
  status!: JobStatus;

  // The due time of the newest execution whose result was recorded. An execution due at that time or
  // before it is outdated, so that a repeated or late message changes nothing. Written and compared
  // with SQL, so that it keeps its microseconds.
  @Column({ name: 'last_run_at', type: 'timestamptz', nullable: true })
  lastRunAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

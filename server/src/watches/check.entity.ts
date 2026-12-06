import { Check as CheckConstraint, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { FAILURE_REASONS, type FailureReason } from './failure-reason.js';
import { Watch } from './watch.entity.js';

export type CheckResult = 'unchanged' | 'changed' | 'failed';

// One Check of a Watch, for the due time it was sent for. Rows are written with SQL, so that the
// due time keeps its microseconds.
@Entity('checks')
@Unique(['watchId', 'dueAt'])
@CheckConstraint(`"result" IN ('unchanged', 'changed', 'failed')`)
@CheckConstraint(`"failure_reason" IN (${FAILURE_REASONS.map((reason) => `'${reason}'`).join(', ')})`)
export class Check {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Watch, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'watch_id' })
  watch?: Watch;

  @Column({ name: 'watch_id', type: 'uuid' })
  watchId!: string;

  @Column({ name: 'due_at', type: 'timestamptz' })
  dueAt!: Date;

  @Column({ type: 'text' })
  result!: CheckResult;

  @Column({ type: 'text', nullable: true })
  value!: string | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason!: FailureReason | null;

  // The scheduler deletes Checks saved more than 7 days ago.
  @Index('IDX_checks_created_at')
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

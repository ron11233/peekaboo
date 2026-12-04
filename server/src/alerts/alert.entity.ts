import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { Change } from '../watches/change.entity.js';
import { Watch } from '../watches/watch.entity.js';

// The Postgres notification channel that wakes the Alert sender.
export const ALERT_CHANNEL = 'alerts';

export type AlertType = 'change' | 'broken';

// A message for the User of a Watch, saved with what it tells about and sent later.
@Entity('alerts')
// One Alert per Change.
@Unique(['changeId'])
// One Broken Alert per Watch.
@Index('IDX_alerts_broken', ['watchId'], { unique: true, where: `"type" = 'broken'` })
// The sender takes the oldest unsent Alert.
@Index('IDX_alerts_unsent', ['createdAt'], { where: `"sent_at" IS NULL` })
@Check(`"type" IN ('change', 'broken')`)
// A Change Alert tells about a Change, a Broken one has none.
@Check(`("type" = 'change') = ("change_id" IS NOT NULL)`)
export class Alert {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Watch, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'watch_id' })
  watch?: Watch;

  @Index()
  @Column({ name: 'watch_id', type: 'uuid' })
  watchId!: string;

  @Column({ type: 'text' })
  type!: AlertType;

  @ManyToOne(() => Change, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'change_id' })
  change?: Change;

  // Null for a Broken Alert.
  @Column({ name: 'change_id', type: 'uuid', nullable: true })
  changeId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  // Null while unsent.
  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt!: Date | null;

  // How many sends have failed.
  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  // After a failed send, when the Alert is due again.
  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true })
  nextAttemptAt!: Date | null;

  // Set once the last attempt failed: never sent again unless revived by hand.
  @Column({ name: 'set_aside_at', type: 'timestamptz', nullable: true })
  setAsideAt!: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;
}

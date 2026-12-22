import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../users/user.entity.js';
import { FAILURE_REASONS, type FailureReason } from './failure-reason.js';

// Lower case, as stored and as sent to clients.
export type WatchStatus = 'pending' | 'active' | 'broken';

// How the page of a Watch is read.
export type ReadingMethod = 'plain' | 'browser';

// What a User asked to watch on a page. When it is checked is up to its jobs (see jobs/).
@Entity('watches')
// The scheduler deletes Pending Watches created more than 24 hours ago.
@Index('IDX_watches_pending_created', ['createdAt'], { where: `"status" = 'pending'` })
@Check(`"status" IN ('pending', 'active', 'broken')`)
@Check(`"failure_reason" IN (${FAILURE_REASONS.map((reason) => `'${reason}'`).join(', ')})`)
@Check(`"reading_method" IN ('plain', 'browser')`)
export class Watch {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index()
  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  // Stored exactly as sent.
  @Column({ name: 'page_address', type: 'text' })
  pageAddress!: string;

  // The host name of the page address, lowercase and without the port: requests to one website are
  // paced together. Set at creation. Null only in rows written by hand, which the scheduler then
  // groups by page address.
  @Column({ type: 'text', nullable: true })
  website!: string | null;

  @Column({ type: 'text' })
  selector!: string;

  // In the order the User gave them.
  @Column({ name: 'alternative_selectors', type: 'text', array: true })
  alternativeSelectors!: string[];

  @Column({ type: 'text', default: 'pending' })
  status!: WatchStatus;

  // Null until the first Check has read the value.
  @Column({ name: 'observed_value', type: 'text', nullable: true })
  observedValue!: string | null;

  // Set together with the first value, then never changed. Not shown by the API.
  @Column({ name: 'reading_method', type: 'text', nullable: true })
  readingMethod!: ReadingMethod | null;

  // Of a Pending Watch, why the first Check could not read a value. Of a Broken one, the reason of
  // its last Failure. Otherwise null.
  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason!: FailureReason | null;

  // The value the User confirmed. Null while the Watch is Pending.
  @Column({ type: 'text', nullable: true })
  baseline!: string | null;

  // When the User confirmed the first Baseline. Null while the Watch is Pending.
  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

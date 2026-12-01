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

// Lower case, as stored and as sent to clients.
export type WatchStatus = 'pending' | 'active' | 'broken';

// What a User asked to watch on a page. Later tickets add their own columns.
@Entity('watches')
@Check(`"status" IN ('pending', 'active', 'broken')`)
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

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

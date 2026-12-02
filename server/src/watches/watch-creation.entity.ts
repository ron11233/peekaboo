import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { User } from '../users/user.entity.js';

// One row per Watch created in the last hour, to limit how fast a User creates Watches. It outlives
// the Watch on purpose: deleting a Watch must not give its creation back. `watchId` has no foreign key.
@Entity('watch_creations')
@Index(['userId', 'createdAt'])
export class WatchCreation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  @Column({ name: 'watch_id', type: 'uuid' })
  watchId!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

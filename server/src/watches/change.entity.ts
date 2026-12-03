import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Watch } from './watch.entity.js';

// A value found different from the Baseline on two looks. The new value became the Baseline.
@Entity('changes')
// The list looks for the newest Change of each Watch.
@Index(['watchId', 'createdAt'])
export class Change {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Watch, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'watch_id' })
  watch?: Watch;

  @Column({ name: 'watch_id', type: 'uuid' })
  watchId!: string;

  @Column({ name: 'old_value', type: 'text' })
  oldValue!: string;

  @Column({ name: 'new_value', type: 'text' })
  newValue!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

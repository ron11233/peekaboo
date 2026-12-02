import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

// The scheduler record: one row, created by a migration, holding the last minute a run claimed.
@Entity('scheduler_runs')
@Check(`"id" = 1`)
export class SchedulerRun {
  @PrimaryColumn({ type: 'smallint' })
  id!: number;

  @Column({ name: 'last_minute', type: 'timestamptz' })
  lastMinute!: Date;
}

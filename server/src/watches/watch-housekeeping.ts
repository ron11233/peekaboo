import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { printMetrics } from '../metrics.js';
import { batchDelete, deleteInBatches, type Housekeeping } from '../scheduler/cleanup.js';

// Pending Watches created more than 24 hours ago, and Checks saved more than 7 days ago, oldest first.
// Rows locked by someone else, such as a Confirm in progress, are skipped. Deleting a Watch also
// deletes its Checks, Changes and Alerts. Its first-check job, which runs once, goes with the old
// one-off jobs.
const EXPIRED_PENDING_WATCHES = batchDelete('watches', `status = 'pending' AND created_at < now() - interval '24 hours'`);
const OLD_CHECKS = batchDelete('checks', `created_at < now() - interval '7 days'`);

// The Checks saved in the previous calendar minute (database time), for the rate alarms.
const LAST_MINUTE_CHECKS = `SELECT count(*)::int AS checks,
    count(*) FILTER (WHERE result = 'changed')::int AS changed,
    count(*) FILTER (WHERE result = 'failed')::int AS failed
  FROM checks
  WHERE created_at >= date_trunc('minute', now()) - interval '1 minute' AND created_at < date_trunc('minute', now())`;

// What the scheduler does for Watches on each run it claims.
@Injectable()
export class WatchHousekeeping implements Housekeeping {
  private readonly logger = new Logger(WatchHousekeeping.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  // Prints how many Checks were saved in the previous minute, and how many of them found a Change or
  // failed, 0 included. An error is logged and the line skipped.
  async beforeRun(): Promise<void> {
    try {
      const [{ checks, changed, failed }] = await this.dataSource.query(LAST_MINUTE_CHECKS);
      printMetrics({ Checks: checks, ChecksChanged: changed, ChecksFailed: failed });
    } catch (error) {
      this.logger.error(`Could not count the Checks of the last minute: ${error instanceof Error ? error.message : error}`);
    }
  }

  async cleanUp(): Promise<string> {
    const pending = await deleteInBatches(this.dataSource, this.logger, 'expired Pending Watches', EXPIRED_PENDING_WATCHES);
    const checks = await deleteInBatches(this.dataSource, this.logger, 'old Checks', OLD_CHECKS);
    return `${pending} expired Pending Watch(es), ${checks} old Check(s)`;
  }
}

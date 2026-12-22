import type { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

// Clean-up: each batch is its own transaction, and a run deletes at most 20 batches of each kind.
export const CLEANUP_BATCH_SIZE = 1000;
const CLEANUP_MAX_BATCHES = 20;

// A delete of at most one batch of the oldest rows that match, skipping rows locked by someone else.
// The batch is picked once, in a materialized CTE. As a plain `IN (subquery)`, a nested-loop plan runs
// the subquery again for each row, and SKIP LOCKED then also skips the rows this delete has just
// removed and takes the next ones, so that one statement can delete every old row.
export const batchDelete = (table: string, condition: string) =>
  `WITH batch AS MATERIALIZED (
     SELECT id FROM ${table} WHERE ${condition}
     ORDER BY created_at LIMIT ${CLEANUP_BATCH_SIZE} FOR UPDATE SKIP LOCKED)
   DELETE FROM ${table} WHERE id IN (SELECT id FROM batch)`;

// Runs a delete statement batch by batch until a batch deletes less than a full batch, or the batch
// limit is reached. An error is logged and ends this kind for this run; the next run tries again.
// Returns how many rows were deleted.
export async function deleteInBatches(dataSource: DataSource, logger: Logger, what: string, statement: string): Promise<number> {
  let deleted = 0;
  try {
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
      // For a DELETE, the postgres driver answers [rows, number of rows].
      const [, count]: [unknown, number] = await dataSource.query(statement);
      deleted += count;
      if (count < CLEANUP_BATCH_SIZE) break;
    }
  } catch (error) {
    logger.error(`Could not delete ${what}: ${error instanceof Error ? error.message : error}`);
  }
  return deleted;
}

// Work of the domain that the scheduler does on each run it claims, such as deleting old rows and
// printing metrics. The scheduler itself knows only jobs.
export interface Housekeeping {
  // Before the executions are sent. Must not throw.
  beforeRun?(): Promise<void>;
  // After they are sent, unless the scheduler is stopping. Returns what was done, for the log.
  cleanUp?(): Promise<string>;
}
export const HOUSEKEEPING = 'HOUSEKEEPING';

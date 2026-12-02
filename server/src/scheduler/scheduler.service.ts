import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PlainCheckQueue } from '../plain-check/plain-check-queue.js';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';

const BATCH_SIZE = 10;

interface DueWatch {
  id: string;
  due_at: string;
}

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly queue: PlainCheckQueue,
  ) {}

  // One run: claims the current calendar minute (database time) and sends a job for each due Active
  // Watch. Only one run per minute proceeds. `stop` ends the run after the current batch.
  async runOnce(stop?: AbortSignal): Promise<void> {
    // For an UPDATE, the postgres driver answers [rows, number of rows].
    const [, claimed] = await this.dataSource.query(
      `UPDATE scheduler_runs SET last_minute = date_trunc('minute', now())
       WHERE last_minute < date_trunc('minute', now())`,
    );
    if (claimed === 0) {
      this.logger.log('This minute is already claimed');
      return;
    }
    // Watches whose job could not be sent: they wait for the next minute's run.
    const failed: string[] = [];
    let sent = 0;
    while (!stop?.aborted) {
      const batch = await this.sendBatch(failed);
      sent += batch.sent;
      if (batch.total === 0) break;
      if (batch.sent === 0) {
        this.logger.error('A whole batch could not be sent, the run stops');
        break;
      }
    }
    this.logger.log(`Run done: ${sent} job(s) sent, ${failed.length} failed`);
  }

  // Locks up to 10 due Watches that nobody else holds, oldest first, and sends their jobs one by one.
  // The next due time moves only for a job that was sent, in the same transaction.
  private sendBatch(failed: string[]): Promise<{ total: number; sent: number }> {
    return this.dataSource.transaction(async (manager) => {
      const due: DueWatch[] = await manager.query(
        `SELECT id, to_json(next_due_at) #>> '{}' AS due_at FROM watches
         WHERE status = 'active' AND next_due_at <= now() AND id <> ALL($1::uuid[])
         ORDER BY next_due_at LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED`,
        [failed],
      );
      let sent = 0;
      for (const { id, due_at } of due) {
        try {
          await this.queue.send({ watchId: id, dueAt: due_at });
        } catch (error) {
          failed.push(id);
          this.logger.warn(`Could not send the job of Watch ${id}: ${error instanceof Error ? error.message : error}`);
          continue;
        }
        // The original due time plus a whole number of intervals: the first slot after now.
        await manager.query(
          `UPDATE watches SET next_due_at = next_due_at
             + make_interval(mins => $2 * (floor(extract(epoch FROM now() - next_due_at) / ($2 * 60))::int + 1))
           WHERE id = $1`,
          [id, CHECK_INTERVAL_MINUTES],
        );
        sent += 1;
      }
      return { total: due.length, sent };
    });
  }
}

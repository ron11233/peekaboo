import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { printMetrics } from '../metrics.js';
import type { AlertType } from './alert.entity.js';
import { brokenEmail, type BrokenDetails } from './broken-email.js';
import { changeEmail, type ChangeDetails } from './change-email.js';
import { EmailSender } from './email-sender.js';

// The details of the other type of Alert are null.
type UnsentAlert = ChangeDetails & BrokenDetails & { id: string; watchId: string; attempts: number; type: AlertType };

@Injectable()
export class AlertSenderService {
  private readonly logger = new Logger(AlertSenderService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly email: EmailSender,
  ) {}

  // One round: sends the due Alerts, oldest first. One that fails is left out for the rest of the
  // round. `stop` ends the round after the current Alert. Throws if the database cannot be asked for
  // the next Alert.
  async sendRound(stop: AbortSignal, retryDelaysSeconds: number[]): Promise<void> {
    const failed: string[] = [];
    while (!stop.aborted && (await this.sendNext(failed, retryDelaysSeconds)));
  }

  // Prints the age in seconds of the oldest Alert neither sent nor set aside, or 0 if there is none,
  // for the unsent-Alert alarm. An error is logged and the line skipped.
  async printOldestUnsent(): Promise<void> {
    try {
      const [{ seconds }] = await this.dataSource.query(
        `SELECT coalesce(extract(epoch FROM now() - min(created_at)), 0)::float AS seconds
         FROM alerts WHERE sent_at IS NULL AND set_aside_at IS NULL`,
      );
      printMetrics({ OldestUnsentAlertSeconds: Math.round(seconds) }, 'Seconds');
    } catch (error) {
      this.logger.error(`Could not find the oldest unsent Alert: ${reason(error)}`);
    }
  }

  // In one transaction: locks one due Alert that nobody else holds, sends it, and marks it sent or
  // records the failed attempt. Only the Alert is locked. A crash between sending and committing sends
  // it again later. False if there was none.
  private async sendNext(failed: string[], retryDelaysSeconds: number[]): Promise<boolean> {
    let alert: UnsentAlert | undefined;
    let setAside = false;
    try {
      await this.dataSource.transaction(async (manager) => {
        // The User's email as it is now.
        [alert] = await manager.query(
          `SELECT a.id, a.watch_id AS "watchId", a.type, a.attempts, u.email AS "to", w.page_address AS "pageAddress",
             c.old_value AS "oldValue", c.new_value AS "newValue",
             w.failure_reason AS "failureReason", w.baseline AS "lastValue"
           FROM alerts a
           LEFT JOIN changes c ON c.id = a.change_id
           JOIN watches w ON w.id = a.watch_id
           JOIN users u ON u.id = w.user_id
           WHERE a.sent_at IS NULL AND a.set_aside_at IS NULL
             AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= now())
             AND a.id <> ALL($1::uuid[])
           ORDER BY a.created_at, a.id LIMIT 1
           FOR UPDATE OF a SKIP LOCKED`,
          [failed],
        );
        if (!alert) return;
        const email = alert.type === 'broken' ? brokenEmail(alert) : changeEmail(alert);
        try {
          await this.email.send(email);
        } catch (error) {
          // Only a failed send counts as an attempt. It is recorded while the Alert is still locked,
          // so that no other sender can try it and miscount.
          failed.push(alert.id);
          const attempts = alert.attempts + 1;
          this.logger.error(`Alert ${alert.id} of Watch ${alert.watchId} failed to send, attempt ${attempts}: ${reason(error)}`);
          // There is no wait after the last attempt.
          const delay = retryDelaysSeconds[attempts - 1] ?? null;
          setAside = delay === null;
          await manager.query(
            `UPDATE alerts SET attempts = $2, last_error = $3,
               next_attempt_at = clock_timestamp() + $4::int * interval '1 second',
               set_aside_at = CASE WHEN $4::int IS NULL THEN clock_timestamp() END
             WHERE id = $1`,
            [alert.id, attempts, reason(error), delay],
          );
          return;
        }
        await manager.query(`UPDATE alerts SET sent_at = clock_timestamp() WHERE id = $1`, [alert.id]);
      });
      // Only once committed.
      if (alert && setAside) {
        this.logger.error(`Alert ${alert.id} of Watch ${alert.watchId} is set aside and will not be sent again`);
        printMetrics({ AlertsSetAside: 1 });
      }
    } catch (error) {
      if (!alert) throw error;
      failed.push(alert.id);
      this.logger.error(`Alert ${alert.id} of Watch ${alert.watchId} failed and stays unsent: ${reason(error)}`);
    }
    return alert !== undefined;
  }
}

// One line, with the cause that `fetch` keeps apart.
function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
  return `${error.message}${cause}`.replaceAll('\n', ' ');
}

import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { changeEmail, type ChangeDetails } from './change-email.js';
import { EmailSender } from './email-sender.js';

type UnsentAlert = ChangeDetails & { id: string; watchId: string };

@Injectable()
export class AlertSenderService {
  private readonly logger = new Logger(AlertSenderService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly email: EmailSender,
  ) {}

  // One round: sends the unsent Alerts, oldest first. One that fails stays unsent and is left out for
  // the rest of the round. `stop` ends the round after the current Alert. Throws if the database
  // cannot be asked for the next Alert.
  async sendRound(stop: AbortSignal): Promise<void> {
    const failed: string[] = [];
    while (!stop.aborted && (await this.sendNext(failed)));
  }

  // In one transaction: locks one unsent Alert that nobody else holds, sends it and marks it sent.
  // Only the Alert is locked. A crash between sending and committing sends it again later. False if
  // there was none.
  private async sendNext(failed: string[]): Promise<boolean> {
    let alert: UnsentAlert | undefined;
    try {
      await this.dataSource.transaction(async (manager) => {
        // The User's email as it is now.
        [alert] = await manager.query(
          `SELECT a.id, a.watch_id AS "watchId", u.email AS "to", w.page_address AS "pageAddress",
             c.old_value AS "oldValue", c.new_value AS "newValue"
           FROM alerts a
           JOIN changes c ON c.id = a.change_id
           JOIN watches w ON w.id = a.watch_id
           JOIN users u ON u.id = w.user_id
           WHERE a.sent_at IS NULL AND a.id <> ALL($1::uuid[])
           ORDER BY a.created_at, a.id LIMIT 1
           FOR UPDATE OF a SKIP LOCKED`,
          [failed],
        );
        if (!alert) return;
        await this.email.send(changeEmail(alert));
        await manager.query(`UPDATE alerts SET sent_at = clock_timestamp() WHERE id = $1`, [alert.id]);
      });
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

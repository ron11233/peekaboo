import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import pg from 'pg';
import { readDatabaseSettings } from '../database/database-settings.js';
import { ALERT_CHANNEL } from './alert.entity.js';

const RECONNECT_DELAY_MS = 1000;

// Keeps one database connection listening for new Alerts until `stop`, and calls `wake` for each
// notification. It also calls `wake` each time it starts to listen, because notifications sent
// while nobody listened are lost.
export async function listenForAlerts(wake: () => void, stop: AbortSignal): Promise<void> {
  const logger = new Logger('AlertListener');
  const stopped = new Promise<void>((resolve) => stop.addEventListener('abort', () => resolve(), { once: true }));
  const { username, ...settings } = readDatabaseSettings(process.env);

  while (!stop.aborted) {
    const client = new pg.Client({
      ...settings,
      user: username,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      idle_in_transaction_session_timeout: 30_000,
    });
    const lost = new Promise<void>((resolve) => client.once('end', () => resolve()));
    client.on('error', (error) => logger.warn(`The listening connection failed: ${error.message}`));
    client.on('notification', wake);
    try {
      await client.connect();
      await client.query(`LISTEN ${ALERT_CHANNEL}`);
      wake();
      if (!stop.aborted) await Promise.race([lost, stopped]);
    } catch (error) {
      logger.warn(`Cannot listen for Alerts: ${error instanceof Error ? error.message : error}`);
    }
    await client.end().catch(() => {});
    await sleep(RECONNECT_DELAY_MS, undefined, { signal: stop }).catch(() => {});
  }
}

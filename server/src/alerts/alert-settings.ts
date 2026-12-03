import { webAddress } from '../queue/queue-settings.js';

const DEFAULT_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 86_400;

// Reads the settings of the Alert sender. An error names the setting but never shows a value.
export function readAlertSettings(env: NodeJS.ProcessEnv) {
  // The only destination so far: without one the sender does not start.
  const inbox = env.FAKE_INBOX_URL;
  if (!inbox?.trim()) {
    throw new Error('Setting FAKE_INBOX_URL is missing');
  }
  const fakeInboxUrl = webAddress('FAKE_INBOX_URL', inbox);
  if (env.NODE_ENV === 'production') {
    throw new Error('Setting FAKE_INBOX_URL is not allowed when NODE_ENV is "production"');
  }

  const interval = env.ALERT_BACKUP_INTERVAL_SECONDS ?? String(DEFAULT_INTERVAL_SECONDS);
  if (!/^\d+$/.test(interval) || Number(interval) < 1 || Number(interval) > MAX_INTERVAL_SECONDS) {
    throw new Error(`Setting ALERT_BACKUP_INTERVAL_SECONDS must be a whole number of seconds from 1 to ${MAX_INTERVAL_SECONDS}`);
  }
  return { fakeInboxUrl, backupIntervalSeconds: Number(interval) };
}

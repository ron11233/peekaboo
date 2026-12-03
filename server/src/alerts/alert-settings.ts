import { webAddress } from '../queue/queue-settings.js';

const DEFAULT_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 86_400;
// The waits after the 1st to 4th failed send: 1 min, 10 min, 1 h and 6 h. The 5th is the last.
const DEFAULT_RETRY_DELAYS = '60,600,3600,21600';
const MAX_RETRY_DELAY_SECONDS = 86_400;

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
  const delays = (env.ALERT_RETRY_DELAYS_SECONDS ?? DEFAULT_RETRY_DELAYS).split(',');
  if (delays.length !== 4 || !delays.every((delay) => /^\d+$/.test(delay) && Number(delay) <= MAX_RETRY_DELAY_SECONDS)) {
    throw new Error(`Setting ALERT_RETRY_DELAYS_SECONDS must be four whole numbers of seconds from 0 to ${MAX_RETRY_DELAY_SECONDS}, separated by commas`);
  }

  const paused = env.ALERT_SENDING_PAUSED ?? 'false';
  if (paused !== 'true' && paused !== 'false') {
    throw new Error('Setting ALERT_SENDING_PAUSED must be "true" or "false"');
  }

  return {
    fakeInboxUrl,
    backupIntervalSeconds: Number(interval),
    retryDelaysSeconds: delays.map(Number),
    paused: paused === 'true',
  };
}

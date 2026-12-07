import { webAddress } from '../queue/queue-settings.js';
import { readRetryDelays } from '../retry-delays.js';

const DEFAULT_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 86_400;
// The waits after the 1st to 4th failed send: 1 min, 10 min, 1 h and 6 h. The 5th is the last.
const DEFAULT_RETRY_DELAYS = '60,600,3600,21600';

export type EmailSettings =
  | { sender: 'fake-inbox'; fakeInboxUrl: string }
  | { sender: 'ses'; fromAddress: string; region: string; endpoint?: string };

// `alerts@domain` or `Name <alerts@domain>`.
const FROM_ADDRESS = /^(?:[^<>]*<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/;
// Such as `us-east-1` or `ap-southeast-2`.
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

// Where emails go. An error names the setting but never shows a value.
function readEmailSettings(env: NodeJS.ProcessEnv): EmailSettings {
  const sender = env.EMAIL_SENDER ?? 'fake-inbox';
  if (sender === 'fake-inbox') {
    const inbox = env.FAKE_INBOX_URL;
    if (!inbox?.trim()) {
      throw new Error('Setting FAKE_INBOX_URL is missing');
    }
    const fakeInboxUrl = webAddress('FAKE_INBOX_URL', inbox);
    if (env.NODE_ENV === 'production') {
      throw new Error('Setting FAKE_INBOX_URL is not allowed when NODE_ENV is "production"');
    }
    return { sender, fakeInboxUrl };
  }
  if (sender !== 'ses') {
    throw new Error('Setting EMAIL_SENDER must be "fake-inbox" or "ses"');
  }

  const fromAddress = env.SES_FROM_ADDRESS?.trim();
  if (!fromAddress) throw new Error('Setting SES_FROM_ADDRESS is missing');
  if (!FROM_ADDRESS.test(fromAddress)) {
    throw new Error('Setting SES_FROM_ADDRESS must be an email address, alone or as "Name <address>"');
  }
  const region = env.AWS_REGION?.trim();
  if (!region) throw new Error('Setting AWS_REGION is missing');
  if (!REGION.test(region)) throw new Error('Setting AWS_REGION must be an AWS region, such as "us-east-1"');
  // Only tests and local development set an endpoint, to reach LocalStack instead of SES.
  const endpoint = env.SES_ENDPOINT?.trim() ? webAddress('SES_ENDPOINT', env.SES_ENDPOINT) : undefined;
  return { sender, fromAddress, region, endpoint };
}

// Reads the settings of the Alert sender. An error names the setting but never shows a value.
export function readAlertSettings(env: NodeJS.ProcessEnv) {
  const email = readEmailSettings(env);

  const interval = env.ALERT_BACKUP_INTERVAL_SECONDS ?? String(DEFAULT_INTERVAL_SECONDS);
  if (!/^\d+$/.test(interval) || Number(interval) < 1 || Number(interval) > MAX_INTERVAL_SECONDS) {
    throw new Error(`Setting ALERT_BACKUP_INTERVAL_SECONDS must be a whole number of seconds from 1 to ${MAX_INTERVAL_SECONDS}`);
  }
  const retryDelaysSeconds = readRetryDelays(env, 'ALERT_RETRY_DELAYS_SECONDS', DEFAULT_RETRY_DELAYS);

  const paused = env.ALERT_SENDING_PAUSED ?? 'false';
  if (paused !== 'true' && paused !== 'false') {
    throw new Error('Setting ALERT_SENDING_PAUSED must be "true" or "false"');
  }

  return {
    email,
    backupIntervalSeconds: Number(interval),
    retryDelaysSeconds,
    paused: paused === 'true',
  };
}

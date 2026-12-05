import { readRetryDelays } from '../retry-delays.js';

// The waits after the 1st to 4th Failure in a row: 15 min, 1 h, 4 h and 12 h.
const DEFAULT_RETRY_DELAYS = '900,3600,14400,43200';

export const CHECK_RETRY_DELAYS = 'CHECK_RETRY_DELAYS';

export const readCheckRetryDelays = (env: NodeJS.ProcessEnv) =>
  readRetryDelays(env, 'CHECK_RETRY_DELAYS_SECONDS', DEFAULT_RETRY_DELAYS);

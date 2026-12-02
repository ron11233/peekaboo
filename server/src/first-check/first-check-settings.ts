import { readQueueSettings } from '../queue/queue-settings.js';

export const readFirstCheckSettings = (env: NodeJS.ProcessEnv) => readQueueSettings(env, 'FIRST_CHECK_QUEUE_URL');

// SQS delays a message by whole seconds, at most 900.
const MAX_DELAY_SECONDS = 900;
const DEFAULT_DELAY_SECONDS = 10;

export const SECOND_LOOK_DELAY = 'SECOND_LOOK_DELAY';

// How long after a differing value the second look comes.
export function readSecondLookDelay(env: NodeJS.ProcessEnv): number {
  const value = env.SECOND_LOOK_DELAY_SECONDS;
  if (value === undefined) return DEFAULT_DELAY_SECONDS;
  if (!/^\d+$/.test(value) || Number(value) > MAX_DELAY_SECONDS) {
    throw new Error(`Setting SECOND_LOOK_DELAY_SECONDS must be a whole number of seconds from 0 to ${MAX_DELAY_SECONDS}`);
  }
  return Number(value);
}

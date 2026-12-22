// How the scheduler spreads the jobs of one website over a minute. No runtime imports, so that the
// tests can load this file directly.

// At most this many jobs per website in one scheduler run.
export const WEBSITE_CAP = 60;

export const SPREAD_DELAYS_SETTING = 'SCHEDULER_SPREAD_DELAYS';

// The delay of a website's job number `index` (from 0) in this run: one second after the one before,
// starting at the website's start second and wrapping at 60.
export function spreadDelay(startSecond: number, index: number): number {
  return (startSecond + index) % 60;
}

// A website's start second for one run.
export function randomStartSecond(): number {
  return Math.floor(Math.random() * 60);
}

// Whether jobs are delayed: unset means yes, `off` means no. Any other value is refused.
export function readSpreadDelays(env: NodeJS.ProcessEnv): boolean {
  const value = env[SPREAD_DELAYS_SETTING];
  if (value === undefined) return true;
  if (value === 'off') return false;
  throw new Error(`Setting ${SPREAD_DELAYS_SETTING} must be "off" or unset`);
}

export const LOOKAHEAD_SETTING = 'SCHEDULER_LOOKAHEAD_SECONDS';
// SQS delays a message by at most 900 seconds. A minute is kept free for the pacing delays.
export const MAX_LOOKAHEAD_SECONDS = 840;
const DEFAULT_LOOKAHEAD_SECONDS = 300;

// How far ahead a run looks for executions: they are sent early, with a delay until they are due.
export function readLookahead(env: NodeJS.ProcessEnv): number {
  const value = env[LOOKAHEAD_SETTING];
  if (value === undefined) return DEFAULT_LOOKAHEAD_SECONDS;
  if (!/^\d+$/.test(value) || Number(value) > MAX_LOOKAHEAD_SECONDS) {
    throw new Error(`Setting ${LOOKAHEAD_SETTING} must be a whole number of seconds from 0 to ${MAX_LOOKAHEAD_SECONDS}`);
  }
  return Number(value);
}

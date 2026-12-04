const MAX_RETRY_DELAY_SECONDS = 86_400;

// Reads a setting with the waits, in seconds, after the 1st to 4th failed attempt. The 5th attempt
// is the last, so there is no fifth wait.
export function readRetryDelays(env: NodeJS.ProcessEnv, name: string, defaults: string): number[] {
  const delays = (env[name] ?? defaults).split(',');
  if (delays.length !== 4 || !delays.every((delay) => /^\d+$/.test(delay) && Number(delay) <= MAX_RETRY_DELAY_SECONDS)) {
    throw new Error(`Setting ${name} must be four whole numbers of seconds from 0 to ${MAX_RETRY_DELAY_SECONDS}, separated by commas`);
  }
  return delays.map(Number);
}

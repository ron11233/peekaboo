const DEFAULT_PAGES = 100;

export const BROWSER_RESTART_AFTER_PAGES = 'BROWSER_RESTART_AFTER_PAGES';

// After how many reads a worker closes its browser, so that it cannot keep growing.
export function readBrowserRestartAfterPages(env: NodeJS.ProcessEnv): number {
  const value = env.BROWSER_RESTART_AFTER_PAGES;
  if (value === undefined) return DEFAULT_PAGES;
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new Error('Setting BROWSER_RESTART_AFTER_PAGES must be a whole number of at least 1');
  }
  return Number(value);
}

// For the workers that have a browser. Reads the setting at once, so that they refuse to start.
export const browserRestartProvider = () => ({
  provide: BROWSER_RESTART_AFTER_PAGES,
  useValue: readBrowserRestartAfterPages(process.env),
});

// The tasks of Peekaboo. Both read one element of a page; the job scheduler runs them the same way.
// first-check: runs once for a new Watch, finds how its page must be read and its first value.
// page-check: runs every Check interval for an Active Watch and records a Check.
export const FIRST_CHECK_TASK = 'first-check';
export const PAGE_CHECK_TASK = 'page-check';

// What both tasks take.
export interface WatchParams {
  watchId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The Watch of a job's params, or undefined if they hold none.
export function watchIdOf(params: Record<string, unknown>): string | undefined {
  const { watchId } = params;
  return typeof watchId === 'string' && UUID.test(watchId) ? watchId : undefined;
}

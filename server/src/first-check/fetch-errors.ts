// Tells apart the errors of requesting and downloading a page. True for a failed request, a broken
// download and a time limit: those are problems with the page. Anything else, also anything
// unrecognised, is our own error. No runtime imports, so that the unit test can load this file.
export function isPageProblem(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // These are the messages of Node's `fetch`.
  if (error instanceof TypeError) return error.message === 'fetch failed' || error.message === 'terminated';
  return error.name === 'TimeoutError';
}

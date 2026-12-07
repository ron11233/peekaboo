// Words that both the popup and the in-page bar (picker.js, which loads this file as a
// web-accessible resource) show, so that they cannot drift apart.
export const PROBLEMS = {
  ended: 'Your sign-in has ended, please sign in again',
  unreachable: "Can't reach Peekaboo, try again",
  cantPick: "Peekaboo can't pick on this page",
};

// The reason sentences of the Broken email (server/src/alerts/broken-email.ts): keep them the same.
export const REASONS = {
  page_gone: 'the page no longer exists',
  blocked: 'the site refused our request',
  unreachable: 'the page could not be reached',
  element_not_found: 'the element you picked was not found; the item may be sold out, or the page redesigned',
  value_too_long: 'the text of the element is now too long to watch',
  address_not_allowed: 'the page, or where it redirects to, is at an address that is not allowed',
  page_too_large: 'the page is larger than 5 MB',
};

// A reason as a sentence of its own, or null for an unknown one.
export function reasonSentence(failureReason) {
  const reason = REASONS[failureReason];
  return reason ? `${reason[0].toUpperCase()}${reason.slice(1)}.` : null;
}

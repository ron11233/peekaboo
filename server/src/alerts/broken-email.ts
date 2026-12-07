import type { FailureReason } from '../watches/failure-reason.js';
import { escapeHtml, footer, pageOf } from './email-page.js';
import type { Email } from './email-sender.js';

const REASONS: Record<FailureReason, string> = {
  page_gone: 'the page no longer exists',
  blocked: 'the site refused our request',
  unreachable: 'the page could not be reached',
  element_not_found: 'the element you picked was not found; the item may be sold out, or the page redesigned',
  value_too_long: 'the text of the element is now too long to watch',
  address_not_allowed: 'the page, or where it redirects to, is at an address that is not allowed',
  page_too_large: 'the page is larger than 5 MB',
};

export interface BrokenDetails {
  to: string;
  pageAddress: string;
  failureReason: FailureReason;
  lastValue: string;
}

const STOPPED = 'A page you watch could not be checked 5 times in a row, so checking has stopped.';
const ADVICE = 'To be told about changes again, create a new Watch.';

// The email of a Watch that became Broken.
export function brokenEmail({ to, pageAddress, failureReason, lastValue }: BrokenDetails): Email {
  const { host, link } = pageOf(pageAddress);
  const reason = REASONS[failureReason];
  return {
    to,
    subject: `Peekaboo: a Watch on ${host} has stopped`,
    html: `<!doctype html>
<html>
<body>
<p>${STOPPED}</p>
<p><strong>Reason:</strong> ${reason}</p>
<p><strong>Last value:</strong></p>
<p>${escapeHtml(lastValue)}</p>
<p><strong>Page:</strong> ${link}</p>
<p>${ADVICE}</p>
<p>${escapeHtml(footer(host))}</p>
</body>
</html>
`,
    text: `${STOPPED}

Reason: ${reason}

Last value:
${lastValue}

Page:
${pageAddress}

${ADVICE}

${footer(host)}
`,
  };
}

import { escapeHtml, footer, pageOf } from './email-page.js';
import type { Email } from './email-sender.js';

export interface ChangeDetails {
  to: string;
  pageAddress: string;
  oldValue: string;
  newValue: string;
}

// The email of a Change.
export function changeEmail({ to, pageAddress, oldValue, newValue }: ChangeDetails): Email {
  const { host, link } = pageOf(pageAddress);
  return {
    to,
    subject: `Peekaboo: a change on ${host}`,
    html: `<!doctype html>
<html>
<body>
<p>A page you watch has changed.</p>
<p><strong>Old value:</strong></p>
<p>${escapeHtml(oldValue)}</p>
<p><strong>New value:</strong></p>
<p>${escapeHtml(newValue)}</p>
<p><strong>Page:</strong> ${link}</p>
<p>${escapeHtml(footer(host))}</p>
</body>
</html>
`,
    text: `A page you watch has changed.

Old value:
${oldValue}

New value:
${newValue}

Page:
${pageAddress}

${footer(host)}
`,
  };
}

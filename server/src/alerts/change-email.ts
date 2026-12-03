import type { Email } from './email-sender.js';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => ENTITIES[character]);

export interface ChangeDetails {
  to: string;
  pageAddress: string;
  oldValue: string;
  newValue: string;
}

// The email of a Change. The values and the address come from outside: they are escaped in the HTML
// copy, and none of them goes in the subject, only the host name of the address.
export function changeEmail({ to, pageAddress, oldValue, newValue }: ChangeDetails): Email {
  const url = URL.parse(pageAddress);
  const clickable = url?.protocol === 'http:' || url?.protocol === 'https:';
  const address = escapeHtml(pageAddress);
  const page = clickable ? `<a href="${escapeHtml(url.href)}">${address}</a>` : address;
  return {
    to,
    subject: `Peekaboo: a change on ${url?.hostname || 'a page'}`,
    html: `<!doctype html>
<html>
<body>
<p>A page you watch has changed.</p>
<p><strong>Old value:</strong></p>
<p>${escapeHtml(oldValue)}</p>
<p><strong>New value:</strong></p>
<p>${escapeHtml(newValue)}</p>
<p><strong>Page:</strong> ${page}</p>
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
`,
  };
}

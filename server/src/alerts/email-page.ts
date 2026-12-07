// What the emails of the Alerts share. Values and addresses come from outside: they are escaped in
// the HTML copy, and none of them goes in the subject, only the host name of the address.
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => ENTITIES[character]);

// The host name for a subject, and the page address as HTML: a link only if it is http or https.
export function pageOf(pageAddress: string): { host: string; link: string } {
  const url = URL.parse(pageAddress);
  const clickable = url?.protocol === 'http:' || url?.protocol === 'https:';
  const address = escapeHtml(pageAddress);
  return {
    host: url?.hostname || 'a page',
    link: clickable ? `<a href="${escapeHtml(url.href)}">${address}</a>` : address,
  };
}

// The last line of every email. Plain text with no link: Alerts are transactional, so there is no
// unsubscribe link.
export const footer = (host: string) =>
  `You get this email because you created a Watch on ${host}. To stop these emails, delete the Watch in the Peekaboo extension.`;

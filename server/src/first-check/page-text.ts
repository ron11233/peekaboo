import * as cheerio from 'cheerio';

// <br> and these elements count as a space, so that "<div>Price</div><div>19</div>" reads
// "Price 19". Inline tags add nothing: "<span>19</span><span>.99</span>" reads "19.99".
const SEPARATORS = [
  'br', 'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav',
  'ol', 'p', 'pre', 'section', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'ul',
].join(',');

export type TextResult = { ok: true; text: string } | { ok: false; problem: string };

// The text of the one element that the selector matches in the page.
export function textOfElement(page: string, selector: string): TextResult {
  // The parser builds the same tree as a browser (for example an implied <tbody>).
  const $ = cheerio.load(page);
  let matches;
  try {
    // Not $(selector): cheerio would build new elements from a selector that looks like HTML.
    matches = $.root().find(selector);
  } catch {
    return { ok: false, problem: 'the selector is invalid' };
  }
  if (matches.length !== 1) {
    return { ok: false, problem: `the selector matches ${matches.length} elements, not 1` };
  }
  const element = matches.first();
  element.find('script, style').remove();
  element.find(SEPARATORS).each((_, found) => {
    $(found).before(' ').after(' ');
  });
  // \s includes the non-breaking space. PostgreSQL cannot store a NUL character.
  const text = (element.is('script, style') ? '' : element.text()).replaceAll('\0', '').replace(/\s+/g, ' ').trim();
  return text ? { ok: true, text } : { ok: false, problem: 'the element has no text' };
}

import * as cheerio from 'cheerio';
import type { FailureReason } from '../watches/failure-reason.js';

// <br> and these elements count as a space, so that "<div>Price</div><div>19</div>" reads
// "Price 19". Inline tags add nothing: "<span>19</span><span>.99</span>" reads "19.99".
const SEPARATORS = [
  'br', 'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav',
  'ol', 'p', 'pre', 'section', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'ul',
].join(',');

// A value longer than this (in Unicode characters, after cleaning) is not stored.
export const MAX_VALUE_LENGTH = 2000;

// `problem` is free text for the logs; `reason` is the fixed code that the User sees.
export type TextResult = { ok: true; text: string } | { ok: false; reason: FailureReason; problem: string };

// Whether cheerio accepts the selector. The API refuses a selector that the worker could not use.
export function isValidSelector(selector: string): boolean {
  try {
    cheerio.load('').root().find(selector);
    return true;
  } catch {
    return false;
  }
}

// The last steps of both reading methods: what an element's text is worth.
export function resultOfText(raw: string): TextResult {
  // \s includes the non-breaking space. PostgreSQL cannot store a NUL character.
  const text = raw.replaceAll('\0', '').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, reason: 'element_not_found', problem: 'the element has no text' };
  // Counted in code points, like PostgreSQL's char_length.
  if ([...text].length > MAX_VALUE_LENGTH) {
    return { ok: false, reason: 'value_too_long', problem: `the text is longer than ${MAX_VALUE_LENGTH} characters` };
  }
  return { ok: true, text };
}

// The text of the one element that the selector matches in the page.
export function textOfElement(page: string, selector: string): TextResult {
  // The parser builds the same tree as a browser (for example an implied <tbody>).
  const $ = cheerio.load(page);
  let matches;
  try {
    // Not $(selector): cheerio would build new elements from a selector that looks like HTML.
    matches = $.root().find(selector);
  } catch {
    return { ok: false, reason: 'element_not_found', problem: 'the selector is invalid' };
  }
  if (matches.length !== 1) {
    return { ok: false, reason: 'element_not_found', problem: `the selector matches ${matches.length} elements, not 1` };
  }
  const element = matches.first();
  element.find('script, style').remove();
  element.find(SEPARATORS).each((_, found) => {
    $(found).before(' ').after(' ');
  });
  return resultOfText(element.is('script, style') ? '' : element.text());
}

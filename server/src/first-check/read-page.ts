import { textOfElement, type TextResult } from './page-text.js';

// Reads the text of one element of a page. `problem` is free text for the logs.
export type ReadPage = (address: string, selector: string) => Promise<TextResult>;

// Kept as one constant: plain requests look like a current Chrome. Update it by hand now and then.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const TIMEOUT_MS = 30_000;

function decode(bytes: ArrayBuffer, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? '')?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// A plain request, following redirects. Any answer other than 2xx is a problem with the page.
export const readPagePlain: ReadPage = async (address, selector) => {
  let page: string;
  try {
    const response = await fetch(address, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html', 'Accept-Language': 'en' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, problem: `the page answered ${response.status}` };
    }
    page = decode(await response.arrayBuffer(), response.headers.get('content-type'));
  } catch (error) {
    return { ok: false, problem: `the page could not be read: ${error instanceof Error ? error.message : error}` };
  }
  return textOfElement(page, selector);
};

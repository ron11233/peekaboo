import { Agent, buildConnector, fetch, type Response } from 'undici';
import { AddressNotAllowedError } from '../network/address-guard.js';
import { addressGuard } from '../network/guard.js';
import type { FailureReason } from '../watches/failure-reason.js';
import { isPageProblem } from './fetch-errors.js';
import { textOfElement, type TextResult } from './page-text.js';

// Reads the text of one element of a page. `problem` is free text for the logs. Throws on our own
// errors.
export type ReadPage = (address: string, selector: string) => Promise<TextResult>;

// Sent by both reading methods, so that they look like a current Chrome. Update it by hand now and then.
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
export const ACCEPT_LANGUAGE = 'en';
// For one reading of a page, by either method.
export const TIMEOUT_MS = 30_000;
// For one reading of a page: the plain method counts the unpacked page, the browser all it downloads.
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
export const PAGE_TOO_LARGE: TextResult = { ok: false, reason: 'page_too_large', problem: 'the page is larger than 5 MiB' };

// Every connection, of each redirect step too, goes only to a checked address.
const connect = buildConnector({ lookup: addressGuard.lookup });
const dispatcher = new Agent({
  connect: (options, callback) => {
    try {
      addressGuard.checkWritten(options.hostname);
    } catch (error) {
      return callback(error as Error, null);
    }
    connect(options, callback);
  },
});

function decode(bytes: Uint8Array, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? '')?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// The reason for an answer other than 2xx, or for a Cloudflare challenge, which comes with any status.
export function reasonOfAnswer(status: number, cfMitigated: string | null | undefined): FailureReason | undefined {
  if (cfMitigated?.toLowerCase() === 'challenge') return 'blocked';
  if (status === 404 || status === 410) return 'page_gone';
  if ([401, 403, 429].includes(status)) return 'blocked';
  return status >= 200 && status < 300 ? undefined : 'unreachable';
}

// The unpacked body, or undefined once it is past the limit, when the download stops at once.
async function bodyWithin(response: Response): Promise<Uint8Array | undefined> {
  if (Number(response.headers.get('content-length')) > MAX_PAGE_BYTES) {
    await response.body?.cancel();
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_PAGE_BYTES) return undefined; // Leaving the loop cancels the download.
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// A plain request, following redirects. Any answer other than 2xx is a problem with the page.
export const readPagePlain: ReadPage = async (address, selector) => {
  let page: string;
  try {
    const response = await fetch(address, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html', 'Accept-Language': ACCEPT_LANGUAGE },
      redirect: 'follow',
      dispatcher,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const reason = reasonOfAnswer(response.status, response.headers.get('cf-mitigated'));
    if (reason) {
      return { ok: false, reason, problem: `the page answered ${response.status}` };
    }
    const body = await bodyWithin(response);
    if (!body) return PAGE_TOO_LARGE;
    page = decode(body, response.headers.get('content-type'));
  } catch (error) {
    // `fetch` fails with the refusal of a connection as its cause.
    const { cause } = error as Error;
    if (cause instanceof AddressNotAllowedError) return { ok: false, reason: 'address_not_allowed', problem: cause.message };
    if (!isPageProblem(error)) throw error;
    // Whatever the cause (DNS, refused connection, TLS, redirect loop, time limit), the page cannot be reached.
    return { ok: false, reason: 'unreachable', problem: `the page could not be read: ${(error as Error).message}` };
  }
  return textOfElement(page, selector);
};

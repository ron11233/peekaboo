import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Browser, chromium, errors, type Page } from 'playwright';
import { BrowserProxy } from '../network/browser-proxy.js';
import { addressGuard } from '../network/guard.js';
import { BROWSER_RESTART_AFTER_PAGES } from './browser-restart-settings.js';
import { resultOfText, type TextResult } from './page-text.js';
import {
  ACCEPT_LANGUAGE, MAX_PAGE_BYTES, PAGE_TOO_LARGE, type ReadPage, reasonOfAnswer, TIMEOUT_MS, USER_AGENT,
} from './read-page.js';

// After "load": at most this long for the network to be quiet, then this long for the element.
const SETTLE_MS = 10_000;
const LOOK_MS = 5_000;
const POLL_MS = 100;
// A single look takes milliseconds. This much is given to the last one even when the time is up.
const LAST_LOOK_MS = 1_000;
// Never requested, so that they neither take time nor count towards the size of a page.
const DROPPED_TYPES = ['image', 'media', 'font'];

// A page that cannot be reached or does not load in time. Apart from a download (see `readIn`),
// anything else, also a crash, a proxy of ours that cannot be reached and anything unrecognised, is
// our own error.
const isPageProblem = (error: unknown): error is Error =>
  error instanceof errors.TimeoutError ||
  (error instanceof Error && error.message.includes('net::ERR_') && !error.message.includes('net::ERR_PROXY_'));

// Runs in the page. `matches` is null for a selector that the browser rejects. Every match counts,
// hidden ones too. The text is there only for exactly one visible element.
function lookAt(selector: string): { matches: number | null; text?: string } {
  let found: NodeListOf<Element>;
  try {
    found = document.querySelectorAll(selector);
  } catch {
    return { matches: null };
  }
  if (found.length !== 1) return { matches: found.length };
  const element = found[0] as HTMLElement;
  // An element with `display: contents` has no box of its own, so its parent's box decides.
  let box: Element | null = element;
  while (box && getComputedStyle(box).display === 'contents') box = box.parentElement;
  // `innerText` alone would give the text of an element that is not displayed.
  const visible = getComputedStyle(element).visibility === 'visible' && box?.checkVisibility();
  return { matches: 1, text: visible ? element.innerText : '' };
}

// Looks until one visible element has text, for a few seconds and never past the deadline.
async function readElement(page: Page, selector: string, deadline: number): Promise<TextResult> {
  const end = Math.min(Date.now() + LOOK_MS, deadline);
  let problem = 'the page could not be looked at in time';
  for (;;) {
    try {
      // `evaluate` has no limit of its own, and a script that never ends would block it.
      const limit = Math.max(end - Date.now(), LAST_LOOK_MS);
      const found = await Promise.race([page.evaluate(lookAt, selector), sleep(limit, undefined, { ref: false })]);
      if (!found) break;
      if (found.matches === null) return { ok: false, reason: 'element_not_found', problem: 'the selector is invalid' };
      if (found.matches === 1) {
        const result = resultOfText(found.text ?? '');
        if (result.ok || result.reason === 'value_too_long') return result;
        problem = 'the element is hidden or has no text';
      } else {
        problem = `the selector matches ${found.matches} elements, not 1`;
      }
    } catch (error) {
      // The page moved to another address while being looked at: look again.
      if (!(error instanceof Error && error.message.includes('Execution context was destroyed'))) throw error;
    }
    if (Date.now() >= end) break;
    await sleep(POLL_MS);
  }
  return { ok: false, reason: 'element_not_found', problem };
}

// Loads the page, lets it settle and reads the element, all within the time limit.
async function readIn(page: Page, address: string, selector: string): Promise<TextResult> {
  const deadline = Date.now() + TIMEOUT_MS;
  // Playwright takes 0 as no limit.
  const timeLeft = (atMost = TIMEOUT_MS) => Math.max(1, Math.min(atMost, deadline - Date.now()));
  try {
    // First only up to the answer, so that a bad status counts even if the page then never loads.
    const response = await page.goto(address, { waitUntil: 'commit', timeout: timeLeft() });
    if (!response) throw new Error('The browser got no answer to the navigation');
    const reason = reasonOfAnswer(response.status(), response.headers()['cf-mitigated']);
    if (reason) return { ok: false, reason, problem: `the page answered ${response.status()}` };
    await page.waitForLoadState('load', { timeout: timeLeft() });
  } catch (error) {
    // A file that the browser would save instead of showing: there is no element in it.
    if (error instanceof Error && error.message.includes('Download is starting')) {
      return { ok: false, reason: 'element_not_found', problem: 'the browser treats the address as a download' };
    }
    if (!isPageProblem(error)) throw error;
    return { ok: false, reason: 'unreachable', problem: `the page could not be read: ${error.message}` };
  }
  try {
    await page.waitForLoadState('networkidle', { timeout: timeLeft(SETTLE_MS) });
  } catch (error) {
    // A network that is never quiet only ends the wait.
    if (!(error instanceof errors.TimeoutError)) throw error;
  }
  return readElement(page, selector, deadline);
}

// One read, in a context of its own: no cookies or storage are kept.
async function readWith(browser: Browser, proxy: BrowserProxy, address: string, selector: string): Promise<TextResult> {
  proxy.reset();
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    extraHTTPHeaders: { 'Accept-Language': ACCEPT_LANGUAGE },
    acceptDownloads: false,
  });
  // Fails only once the context is closing.
  await context.route('**/*', (route) =>
    (DROPPED_TYPES.includes(route.request().resourceType()) ? route.abort() : route.continue()).catch(() => {}));
  // Ends the read at once, whatever the page is doing.
  const tooLarge = new Promise<TextResult>((resolve) => (proxy.onTooLarge = () => resolve(PAGE_TOO_LARGE)));
  try {
    const page = await context.newPage();
    let crashed = false;
    page.on('crash', () => (crashed = true));
    // The host that the page itself was last asked from, after redirects and navigations.
    let host = '';
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) host = new URL(request.url()).hostname;
    });
    const result = await Promise.race([readIn(page, address, selector), tooLarge]);
    if (result.ok && !proxy.tooLarge) return result;
    // A crash or a fault of the proxy can look like a page that does not load or lacks the element.
    if (crashed || !browser.isConnected()) throw new Error('The browser crashed');
    // Past the limit, even if the element was there.
    if (proxy.tooLarge) return PAGE_TOO_LARGE;
    if (proxy.fault) throw proxy.fault;
    // So can a refusal. A refused part of the page, of another host, does not count.
    if (proxy.refused.has(host)) {
      return { ok: false, reason: 'address_not_allowed', problem: `${host} is at an address that is not allowed` };
    }
    return result;
  } finally {
    await context.close();
  }
}

// Reads pages in one Chromium, started when first needed and kept running for a number of reads. Made
// for one read at a time, as the workers do.
@Injectable()
export class BrowserPageReader implements OnModuleDestroy {
  private browser?: Browser;
  // All that the browser sends goes through it.
  private proxy?: BrowserProxy;
  // Reads of the current browser, failed ones too.
  private reads = 0;

  constructor(@Inject(BROWSER_RESTART_AFTER_PAGES) private readonly restartAfter: number) {}

  readonly readPage: ReadPage = async (address, selector) => {
    const { browser, proxy } = await this.running();
    try {
      return await readWith(browser, proxy, address, selector);
    } finally {
      // Closed between reads, so that none is cut off. The next read starts a new one.
      this.reads += 1;
      if (this.reads >= this.restartAfter) await this.close();
    }
  };

  // Starts a browser if there is none, or the last one has died.
  private async running() {
    const proxy = (this.proxy ??= await BrowserProxy.start(addressGuard, MAX_PAGE_BYTES));
    if (!this.browser?.isConnected()) {
      // Playwright would close the browser on a signal, in the middle of the job that the worker
      // still finishes. The worker closes it itself afterwards.
      this.browser = await chromium.launch({
        handleSIGHUP: false,
        handleSIGINT: false,
        handleSIGTERM: false,
        // Loopback and link-local addresses too, which Chromium would otherwise reach directly.
        proxy: { server: proxy.address, bypass: '<-loopback>' },
        // WebRTC would otherwise send UDP past the proxy.
        args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
      this.reads = 0;
    }
    return { browser: this.browser, proxy };
  }

  private async close() {
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close();
  }

  async onModuleDestroy() {
    await this.close();
    this.proxy?.close();
    this.proxy = undefined;
  }
}

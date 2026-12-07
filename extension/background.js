// The background service worker. Sign-in runs here, because the popup closes when Google's
// window takes focus. The popup sends:
// - { type: 'status' } or { type: 'signIn' }, and gets { email, problem }: email is null when
//   signed out, problem is null, 'ended' or 'unreachable';
// - { type: 'listWatches' }, and gets { watches } (as GET /watches gives them) or { problem };
// - { type: 'deleteWatch', id }, and gets { ok: true } (deleted, or already gone) or { problem }.
// - { type: 'startPicking' }: injects the picker (picker.js) into the active tab of the last
//   focused normal window, and gets { ok: true }, or { problem: 'cantPick' } where Chrome refuses.
// - { type: 'getPick', tabId }, and gets { pick }: the tab's pick, or null.
// The picker, in the page, sends { type: 'picked', selector, alternatives, text, address } and
// { type: 'cancelPicking' }. A tab's pick is kept in chrome.storage.session, under pick:<tabId>, as
// { pageAddress, selector, alternatives, text }, until picking ends (Esc, Cancel, leaving or reloading
// the page), the User picks again, or the tab closes. A page changing its own address (pushState,
// #…, Back within the page) keeps it.
// The bar, after a pick, creates and confirms a Watch with these, each for its own tab:
// - { type: 'createWatch' }: POST /watches from the tab's pick. Gets { ok: true, pollIntervalMs,
//   timeLimitMs }, or { problem }: 'invalid_input', 'address_not_allowed', 'watch_limit_reached',
//   'creation_rate_limited', 'first_check_not_queued', 'ended' or 'unreachable'.
// - { type: 'pollWatch' }: GET /watches/:id. Gets { value }, { failureReason } (the Watch is then
//   deleted), { gone: true }, { waiting: true } or { problem }.
// - { type: 'confirmWatch' }: gets { ok: true }, { gone: true } (404 or 409) or { problem }.
// - { type: 'discardWatch' }: deletes the Watch, and gets { ok: true }.
// The Pending Watch's id is kept in chrome.storage.session under watch:<tabId>, until it is
// confirmed or deleted. Picking ending (cancelPicking) or the tab closing deletes it.
import {
  SignInEnded, SignInRefused, Unreachable, apiFetch, signIn, storedSignIn, validSignIn,
} from './auth.js';
import { CHECK_TIME_LIMIT_MS, POLL_INTERVAL_MS } from './config.js';

// Only the name: a message could quote a token or a page value.
const logUnexpected = (error) => {
  if (!(error instanceof Unreachable)) console.error(`Unexpected error: ${error?.name}`);
};

async function signInState(action) {
  try {
    const signedIn = await action();
    return { email: signedIn?.email ?? null, problem: null };
  } catch (error) {
    if (error instanceof SignInEnded) return { email: null, problem: 'ended' };
    // A refused ID token, like a closed Google window, leaves the User signed out with no message.
    if (error instanceof SignInRefused) return { email: null, problem: null };
    logUnexpected(error);
    return { email: (await storedSignIn())?.email ?? null, problem: 'unreachable' };
  }
}

async function apiAnswer(call) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SignInEnded) return { problem: 'ended' };
    logUnexpected(error);
    return { problem: 'unreachable' };
  }
}

async function listWatches() {
  const response = await apiFetch('/watches');
  if (!response.ok) throw new Unreachable();
  return { watches: await response.json() };
}

// A 404 means already deleted, or not the User's: either way it is gone from their list.
async function deleteWatch(id) {
  const response = await apiFetch(`/watches/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (response.status !== 204 && response.status !== 404) throw new Unreachable();
  return { ok: true };
}

const pickKey = (tabId) => `pick:${tabId}`;

async function startPicking() {
  try {
    const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker.js'] });
    return { ok: true };
  } catch {
    // chrome://, the Web Store, file:// and the like.
    return { problem: 'cantPick' };
  }
}

// Only the picker, running in a tab, sends these.
// `address` is the page's address at the click: sender.url keeps the address the page loaded with,
// not one it set itself (pushState).
async function picked({ selector, alternatives, text, address: clicked }, sender) {
  if (!sender.tab) return { ok: false };
  const address = new URL(clicked ?? sender.url);
  address.hash = '';
  const pick = {
    pageAddress: address.href,
    selector: String(selector),
    alternatives: Array.from(alternatives ?? [], String),
    text: String(text),
  };
  await chrome.storage.session.set({ [pickKey(sender.tab.id)]: pick });
  return { ok: true };
}

async function getPick({ tabId }) {
  const key = pickKey(tabId);
  return { pick: (await chrome.storage.session.get(key))[key] ?? null };
}

// The tab's Pending Watch -----------------------------------------------------------------------

const watchKey = (tabId) => `watch:${tabId}`;
const pendingWatch = async (tabId) => (await chrome.storage.session.get(watchKey(tabId)))[watchKey(tabId)] ?? null;
const forgetWatch = (tabId) => chrome.storage.session.remove(watchKey(tabId));

// Deletes the tab's Pending Watch, if it has one. If the delete fails, the clean-up of old Pending
// Watches removes it after 24 hours.
async function discardPending(tabId) {
  const id = await pendingWatch(tabId);
  if (!id) return;
  await forgetWatch(tabId);
  await deleteWatch(id).catch((error) => {
    if (!(error instanceof SignInEnded)) logUnexpected(error);
  });
}

// The refusals of Create Watch that the bar explains, by their `reason`.
const REFUSALS = new Set(['invalid_input', 'address_not_allowed', 'watch_limit_reached', 'creation_rate_limited']);

async function reasonOf(response) {
  try {
    return (await response.json())?.reason;
  } catch {
    return undefined;
  }
}

async function createWatch(tabId) {
  const { pick } = await getPick({ tabId });
  if (!pick) return { problem: 'invalid_input' };
  // A Watch left by an earlier attempt, such as a refused confirm.
  await discardPending(tabId);
  let response;
  try {
    response = await apiFetch('/watches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pageAddress: pick.pageAddress, selector: pick.selector, alternativeSelectors: pick.alternatives }),
    });
  } catch (error) {
    // The one 5xx that is not "can't reach": the Watch was created, then removed.
    if (error instanceof Unreachable && error.response?.status === 500
      && (await reasonOf(error.response)) === 'first_check_not_queued') return { problem: 'first_check_not_queued' };
    throw error;
  }
  if (response.status !== 201) {
    const reason = await reasonOf(response);
    if (REFUSALS.has(reason)) return { problem: reason };
    throw new Unreachable();
  }
  const { id } = await response.json();
  await chrome.storage.session.set({ [watchKey(tabId)]: String(id) });
  // Picking ended (Esc, leaving the page) while the Watch was being created.
  if (!(await getPick({ tabId })).pick) {
    await discardPending(tabId);
    return { problem: 'unreachable' };
  }
  return { ok: true, pollIntervalMs: POLL_INTERVAL_MS, timeLimitMs: CHECK_TIME_LIMIT_MS };
}

async function pollWatch(tabId) {
  const id = await pendingWatch(tabId);
  if (!id) return { gone: true };
  const response = await apiFetch(`/watches/${encodeURIComponent(id)}`);
  if (response.status === 404) {
    await forgetWatch(tabId);
    return { gone: true };
  }
  if (!response.ok) throw new Unreachable();
  const { observedValue, failureReason } = await response.json();
  if (observedValue !== null) return { value: String(observedValue) };
  // The first Check is not tried again: the Watch can never get a value.
  if (failureReason) {
    await discardPending(tabId);
    return { failureReason: String(failureReason) };
  }
  return { waiting: true };
}

async function confirmWatch(tabId) {
  const id = await pendingWatch(tabId);
  if (!id) return { gone: true };
  const response = await apiFetch(`/watches/${encodeURIComponent(id)}/confirm`, { method: 'POST' });
  if (response.status === 404 || response.status === 409) {
    await discardPending(tabId);
    return { gone: true };
  }
  if (!response.ok) throw new Unreachable();
  // Active now: ending picking must not delete it.
  await forgetWatch(tabId);
  return { ok: true };
}

// For the bar's own tab only.
const forTab = (action) => (_message, sender) =>
  (sender.tab ? apiAnswer(() => action(sender.tab.id)) : Promise.resolve({ problem: 'unreachable' }));

// Picking ends --------------------------------------------------------------------------------

async function forget(tabId) {
  await chrome.storage.session.remove(pickKey(tabId));
  await discardPending(tabId);
}

async function cancelPicking(_message, sender) {
  if (sender.tab) await forget(sender.tab.id);
  return { ok: true };
}

// Leaving or reloading the page is handled by the picker (pagehide sends cancelPicking). Tab
// updates are not used: Chrome reports a page changing its own address (pushState) as 'loading'
// too, and that keeps the pick.
chrome.tabs.onRemoved.addListener(forget);

const actions = {
  status: () => signInState(validSignIn),
  signIn: () => signInState(signIn),
  listWatches: () => apiAnswer(listWatches),
  deleteWatch: (message) => apiAnswer(() => deleteWatch(String(message.id))),
  startPicking,
  picked,
  cancelPicking,
  getPick,
  createWatch: forTab(createWatch),
  pollWatch: forTab(pollWatch),
  confirmWatch: forTab(confirmWatch),
  discardWatch: forTab(async (tabId) => {
    await discardPending(tabId);
    return { ok: true };
  }),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const action = actions[message?.type];
  if (!action) return false;
  action(message, sender).then(sendResponse);
  // The answer is sent later.
  return true;
});

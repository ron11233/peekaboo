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
import {
  SignInEnded, SignInRefused, Unreachable, apiFetch, signIn, storedSignIn, validSignIn,
} from './auth.js';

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

const forget = (tabId) => chrome.storage.session.remove(pickKey(tabId));

async function cancelPicking(_message, sender) {
  if (sender.tab) await forget(sender.tab.id);
  return { ok: true };
}

async function getPick({ tabId }) {
  const key = pickKey(tabId);
  return { pick: (await chrome.storage.session.get(key))[key] ?? null };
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
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const action = actions[message?.type];
  if (!action) return false;
  action(message, sender).then(sendResponse);
  // The answer is sent later.
  return true;
});

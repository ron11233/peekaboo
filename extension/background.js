// The background service worker. Sign-in runs here, because the popup closes when Google's
// window takes focus. The popup sends:
// - { type: 'status' } or { type: 'signIn' }, and gets { email, problem }: email is null when
//   signed out, problem is null, 'ended' or 'unreachable';
// - { type: 'listWatches' }, and gets { watches } (as GET /watches gives them) or { problem };
// - { type: 'deleteWatch', id }, and gets { ok: true } (deleted, or already gone) or { problem }.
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

const actions = {
  status: () => signInState(validSignIn),
  signIn: () => signInState(signIn),
  listWatches: () => apiAnswer(listWatches),
  deleteWatch: (message) => apiAnswer(() => deleteWatch(String(message.id))),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const action = actions[message?.type];
  if (!action) return false;
  action(message).then(sendResponse);
  // The answer is sent later.
  return true;
});

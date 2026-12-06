// The background service worker. Sign-in runs here, because the popup closes when Google's
// window takes focus. The popup sends { type: 'status' } or { type: 'signIn' } and gets
// { email, problem }: email is null when signed out, problem is null, 'ended' or 'unreachable'.
import {
  SignInEnded, SignInRefused, Unreachable, signIn, storedSignIn, validSignIn,
} from './auth.js';

const actions = { status: validSignIn, signIn };

async function answer(action) {
  try {
    const signedIn = await action();
    return { email: signedIn?.email ?? null, problem: null };
  } catch (error) {
    if (error instanceof SignInEnded) return { email: null, problem: 'ended' };
    // A refused ID token, like a closed Google window, leaves the User signed out with no message.
    if (error instanceof SignInRefused) return { email: null, problem: null };
    // Only the name: a message could quote a token.
    if (!(error instanceof Unreachable)) console.error(`Unexpected error: ${error?.name}`);
    return { email: (await storedSignIn())?.email ?? null, problem: 'unreachable' };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const action = actions[message?.type];
  if (!action) return false;
  answer(action).then(sendResponse);
  // The answer is sent later.
  return true;
});

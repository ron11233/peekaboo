// Sign-in with Google and calls to the Peekaboo API. Runs in the background service worker, and
// in any extension page. Never log a token.
import { API_URL, GOOGLE_CLIENT_ID } from './config.js';

// The stored sign-in, in chrome.storage.local: { accessToken, refreshToken, email }.
const KEY = 'signIn';
// An access token that ends sooner than this is renewed before it is used.
const RENEW_BEFORE_SECONDS = 30;

// The refresh token was refused: the stored sign-in is wiped. Also thrown when signed out.
export class SignInEnded extends Error {}
// The API could not be reached, or answered 5xx. The sign-in is kept. `response` is the 5xx answer,
// if there was one.
export class Unreachable extends Error {
  constructor(response) {
    super();
    this.response = response;
  }
}
// Google's ID token was not for this sign-in, or the API refused it. Nothing is stored.
export class SignInRefused extends Error {}

export const storedSignIn = async () => (await chrome.storage.local.get(KEY))[KEY] ?? null;
const store = (signIn) => chrome.storage.local.set({ [KEY]: signIn });

// The claims of a JWT, not checked: the API checks its tokens, and the nonce is checked below.
function claims(jwt) {
  const part = String(jwt).split('.')[1] ?? '';
  const binary = atob(part.replaceAll('-', '+').replaceAll('_', '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

function expiresSoon(accessToken) {
  try {
    return claims(accessToken).exp - Date.now() / 1000 < RENEW_BEFORE_SECONDS;
  } catch {
    return true;
  }
}

async function callApi(path, init) {
  let response;
  try {
    response = await fetch(`${API_URL}${path}`, init);
  } catch {
    throw new Unreachable();
  }
  if (response.status >= 500) throw new Unreachable(response);
  return response;
}

const post = (path, body) =>
  callApi(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

// One refresh at a time: calls made meanwhile share it.
let refreshing = null;

function refresh(signIn) {
  refreshing ??= (async () => {
    const response = await post('/auth/refresh', { refreshToken: signIn.refreshToken });
    if (!response.ok) {
      await chrome.storage.local.remove(KEY);
      throw new SignInEnded();
    }
    const renewed = { ...signIn, accessToken: (await response.json()).accessToken };
    await store(renewed);
    return renewed;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// The stored sign-in, with an access token that lasts at least 30 s more; null when signed out.
export async function validSignIn() {
  const signIn = await storedSignIn();
  if (!signIn) return null;
  return expiresSoon(signIn.accessToken) ? refresh(signIn) : signIn;
}

// fetch() for the Peekaboo API, as the signed-in User. On a 401 it refreshes once and retries
// once. Throws SignInEnded or Unreachable; any other answer is returned.
export async function apiFetch(path, init = {}) {
  let signIn = await validSignIn();
  if (!signIn) throw new SignInEnded();
  const call = ({ accessToken }) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${accessToken}`);
    return callApi(path, { ...init, headers });
  };
  const response = await call(signIn);
  if (response.status !== 401) return response;
  signIn = await refresh(signIn);
  return call(signIn);
}

const randomText = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

// Opens Google's sign-in window, then signs in to Peekaboo with the ID token it gives. Returns
// the stored sign-in, or null when the User closed the window.
export async function signIn() {
  const nonce = randomText();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    response_type: 'id_token',
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: 'openid email',
    nonce,
    prompt: 'select_account',
  });

  let redirect;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
  } catch {
    return null;
  }

  const idToken = new URLSearchParams(new URL(redirect).hash.slice(1)).get('id_token');
  let identity;
  try {
    identity = claims(idToken);
  } catch {
    throw new SignInRefused();
  }
  // A token not made for this sign-in may have been replayed: it never reaches the API.
  if (identity?.nonce !== nonce) throw new SignInRefused();

  const response = await post('/auth/google', { idToken });
  if (!response.ok) throw new SignInRefused();
  const { accessToken, refreshToken } = await response.json();
  const signedIn = { accessToken, refreshToken, email: identity.email };
  await store(signedIn);
  return signedIn;
}

// Local defaults. The API address must also be in host_permissions in manifest.json. Real sign-in
// needs your own Google client ID: see "Extension" in the README.
export const API_URL = 'http://127.0.0.1:3000';
export const GOOGLE_CLIENT_ID = 'local-dummy-client-id.apps.googleusercontent.com';
// After Watch this, the bar asks for the Watch's value this often, and gives up after the limit,
// counted from the create.
export const POLL_INTERVAL_MS = 2000;
export const CHECK_TIME_LIMIT_MS = 60000;

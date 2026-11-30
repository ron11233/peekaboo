import { GoogleClaims, GoogleUnreachable, GoogleVerifier, InvalidIdToken } from './google-verifier.js';

// Test mode only. An identity token is the claims written as JSON.
export class FakeGoogleVerifier extends GoogleVerifier {
  async verify(idToken: string) {
    if (idToken === 'google-unreachable') {
      throw new GoogleUnreachable('imitated by the test token');
    }
    try {
      return JSON.parse(idToken) as GoogleClaims | null;
    } catch {
      throw new InvalidIdToken('not JSON');
    }
  }
}

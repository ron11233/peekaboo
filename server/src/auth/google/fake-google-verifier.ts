import { GoogleClaims, GoogleUnreachable, GoogleVerifier, InvalidIdToken } from './google-verifier.js';

const parse = (text: string) => JSON.parse(text) as GoogleClaims | null;
const decode = (part: string) => Buffer.from(part, 'base64url').toString('utf8');

// Test mode only. An identity token is the claims written as JSON, or an unsigned JWT
// (`header.payload.signature`, with `"alg": "none"` in the header and the signature ignored) whose
// payload holds them, as the extension's tests send it.
export class FakeGoogleVerifier extends GoogleVerifier {
  async verify(idToken: string) {
    if (idToken === 'google-unreachable') {
      throw new GoogleUnreachable('imitated by the test token');
    }
    try {
      return parse(idToken);
    } catch {
      // Not plain JSON: maybe an unsigned JWT.
    }
    const parts = idToken.split('.');
    try {
      const header = parts.length === 3 ? (JSON.parse(decode(parts[0])) as { alg?: unknown } | null) : null;
      if (header?.alg === 'none') {
        return parse(decode(parts[1]));
      }
    } catch {
      // Falls through to the refusal below.
    }
    throw new InvalidIdToken('neither JSON nor an unsigned JWT');
  }
}

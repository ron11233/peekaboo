import { OAuth2Client } from 'google-auth-library';
import { GoogleUnreachable, GoogleVerifier, InvalidIdToken } from './google-verifier.js';

// For each attempt to get Google's keys. Without it, a request can wait forever.
const GOOGLE_TIMEOUT_MS = 5000;

// How the library's error messages start. The rest of a message can contain the token.
const LIBRARY_REASONS = [
  'Wrong number of segments',
  "Can't parse token",
  'No pem found',
  'Invalid token signature',
  'No issue time',
  'No expiration time',
  'iat field',
  'exp field',
  'Expiration time too far in future',
  'Token used too early',
  'Token used too late',
  'Invalid issuer',
  'Wrong recipient',
];

// Checks the signature, issuer, client ID and expiry of a Google identity token.
export class RealGoogleVerifier extends GoogleVerifier {
  private readonly google = new OAuth2Client({
    transporterOptions: { timeout: GOOGLE_TIMEOUT_MS },
  });

  constructor(private readonly clientId: string) {
    super();
  }

  async verify(idToken: string) {
    // Two steps, so that a failure to reach Google is not taken for a bad token.
    // The library keeps the keys for as long as Google allows.
    const { certs } = await this.google.getFederatedSignonCertsAsync().catch((error: Error) => {
      throw new GoogleUnreachable(error.message);
    });
    try {
      const ticket = await this.google.verifySignedJwtWithCertsAsync(
        idToken,
        certs,
        this.clientId,
        this.google.issuers,
      );
      return ticket.getPayload();
    } catch (error) {
      const { message } = error as Error;
      const reason = LIBRARY_REASONS.find((start) => message.startsWith(start));
      throw new InvalidIdToken(reason ?? 'unrecognised error');
    }
  }
}

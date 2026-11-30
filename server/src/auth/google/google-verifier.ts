// What an identity token says. Nothing here is checked yet: see AuthService.
export interface GoogleClaims {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
}

// The reasons of these errors are logged, so they must never contain a token.
export class InvalidIdToken extends Error {}
export class GoogleUnreachable extends Error {}

export abstract class GoogleVerifier {
  // Throws InvalidIdToken or GoogleUnreachable.
  abstract verify(idToken: string): Promise<GoogleClaims | null | undefined>;
}

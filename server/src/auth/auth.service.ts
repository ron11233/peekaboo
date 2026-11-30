import { createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Raw, Repository } from 'typeorm';
import { User } from '../users/user.entity.js';
import { GoogleUnreachable, GoogleVerifier, InvalidIdToken } from './google/google-verifier.js';
import { RefreshToken } from './refresh-token.entity.js';

// Counted from sign-in: using the refresh token does not extend it.
const REFRESH_TOKEN_LIFETIME = "interval '30 days'";

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

// Answers never say which check failed. The logs do.
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly google: GoogleVerifier,
    private readonly jwt: JwtService,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(RefreshToken) private readonly refreshTokens: Repository<RefreshToken>,
  ) {}

  async signIn(idToken: string) {
    const identity = await this.checkIdToken(idToken);
    // One statement, so that simultaneous first sign-ins create one User.
    await this.users.upsert(identity, ['googleSubject']);
    const { id: userId } = await this.users.findOneByOrFail({
      googleSubject: identity.googleSubject,
    });

    // The database's clock decides when a token has expired.
    await this.refreshTokens.delete({ userId, expiresAt: Raw((column) => `${column} <= now()`) });
    const refreshToken = randomBytes(32).toString('base64url');
    await this.refreshTokens.insert({
      userId,
      tokenHash: hash(refreshToken),
      expiresAt: () => `now() + ${REFRESH_TOKEN_LIFETIME}`,
    });

    return { accessToken: await this.accessToken(userId), refreshToken };
  }

  async refresh(refreshToken: string) {
    const signIn = await this.refreshTokens.findOneBy({
      tokenHash: hash(refreshToken),
      expiresAt: Raw((column) => `${column} > now()`),
    });
    if (!signIn) {
      this.logger.warn('Refresh refused: unknown or expired refresh token');
      throw new UnauthorizedException();
    }
    return { accessToken: await this.accessToken(signIn.userId) };
  }

  private accessToken(userId: string) {
    return this.jwt.signAsync({ sub: userId });
  }

  // The same rules for the real and the fake Google.
  private async checkIdToken(idToken: string) {
    try {
      const { sub, email, email_verified } = (await this.google.verify(idToken)) ?? {};
      if (typeof sub !== 'string' || !sub) {
        throw new InvalidIdToken('no Google account ID');
      }
      if (typeof email !== 'string' || !email || email_verified !== true) {
        throw new InvalidIdToken('no verified email');
      }
      return { googleSubject: sub, email };
    } catch (error) {
      if (error instanceof InvalidIdToken) {
        this.logger.warn(`Sign-in refused: ${error.message}`);
        throw new UnauthorizedException();
      }
      if (error instanceof GoogleUnreachable) {
        this.logger.error(`Sign-in impossible, Google cannot be reached: ${error.message}`);
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }
}

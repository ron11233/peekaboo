import type { IncomingHttpHeaders } from 'node:http';
import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

export interface AuthenticatedRequest {
  headers: IncomingHttpHeaders;
  // Set by AccessTokenGuard.
  userId: string;
}

// Add `@UseGuards(AccessTokenGuard)` to each protected route: a route without it is open.
// Any module can use it, without importing AuthModule. It does not look the User up in the database.
@Injectable()
export class AccessTokenGuard implements CanActivate {
  private readonly logger = new Logger(AccessTokenGuard.name);

  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const [scheme, token] = request.headers.authorization?.split(' ') ?? [];
    if (scheme !== 'Bearer' || !token) {
      this.logger.warn('Request refused: no access token');
      throw new UnauthorizedException();
    }
    try {
      const { sub } = await this.jwt.verifyAsync<{ sub: string }>(token);
      request.userId = sub;
    } catch (error) {
      // Only the name: some messages quote the token.
      this.logger.warn(`Request refused: ${(error as Error).name}`);
      throw new UnauthorizedException();
    }
    return true;
  }
}

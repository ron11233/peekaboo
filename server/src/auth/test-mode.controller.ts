import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { AccessTokenGuard, type AuthenticatedRequest } from './access-token.guard.js';

// Registered in test mode only, to test the request check.
@Controller('test')
export class TestModeController {
  @Get('me')
  @UseGuards(AccessTokenGuard)
  me(@Req() request: AuthenticatedRequest) {
    return { userId: request.userId };
  }
}

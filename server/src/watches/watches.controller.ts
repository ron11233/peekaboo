import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AccessTokenGuard, type AuthenticatedRequest } from '../auth/access-token.guard.js';
import { type NewWatch, WatchesService } from './watches.service.js';

// PostgreSQL cannot store a NUL character in text, so it is refused here instead of failing later.
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\0');
}

function textField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (!isText(value)) {
    throw new BadRequestException(`${name} must be non-empty text`);
  }
  return value;
}

// Only the shape is checked. Address rules come with a later ticket.
function readNewWatch(body: unknown): NewWatch {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const alternatives = fields.alternativeSelectors;
  if (
    !Array.isArray(alternatives) ||
    !alternatives.every(isText)
  ) {
    throw new BadRequestException('alternativeSelectors must be a list of non-empty text');
  }
  return {
    pageAddress: textField(fields, 'pageAddress'),
    selector: textField(fields, 'selector'),
    alternativeSelectors: alternatives as string[],
  };
}

@Controller('watches')
@UseGuards(AccessTokenGuard)
export class WatchesController {
  constructor(private readonly watches: WatchesService) {}

  @Post()
  create(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.watches.create(request.userId, readNewWatch(body));
  }

  @Get(':id')
  async get(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    const watch = await this.watches.find(request.userId, id);
    if (!watch) throw new NotFoundException();
    return { id: watch.id, status: watch.status, observedValue: watch.observedValue };
  }

  // Makes the observed value the Baseline. Confirming a Watch that is already Active answers 200 again.
  @Post(':id/confirm')
  @HttpCode(200)
  async confirm(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    const result = await this.watches.confirm(request.userId, id);
    switch (result.outcome) {
      case 'confirmed':
        return result.watch;
      case 'broken':
        throw new ConflictException('A Broken Watch cannot be confirmed');
      case 'no-value':
        throw new ConflictException('The Watch has no value to confirm yet');
      default:
        throw new NotFoundException();
    }
  }
}

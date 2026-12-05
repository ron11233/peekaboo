import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { AccessTokenGuard, type AuthenticatedRequest } from '../auth/access-token.guard.js';
import { isValidSelector } from '../first-check/page-text.js';
import { addressGuard } from '../network/guard.js';
import { type NewWatch, WatchesService } from './watches.service.js';

// PostgreSQL cannot store a NUL character in text, so it is refused here instead of failing later.
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\0');
}

// Every refusal of Create Watch carries a fixed code next to its message.
const invalidInput = (message: string) => new BadRequestException({ reason: 'invalid_input', message });
const notAllowed = (message: string) => new UnprocessableEntityException({ reason: 'address_not_allowed', message });

function textField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (!isText(value)) {
    throw invalidInput(`${name} must be non-empty text`);
  }
  return value;
}

// The address is stored as sent: it is only parsed here, to refuse what the worker must not read.
function checkAddress(address: string) {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw invalidInput('pageAddress must be a web address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw notAllowed('pageAddress must start with http:// or https://');
  }
  if (url.username || url.password) {
    throw notAllowed('pageAddress must not contain a user name or password');
  }
}

function readNewWatch(body: unknown): NewWatch {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const alternatives = fields.alternativeSelectors;
  if (
    !Array.isArray(alternatives) ||
    !alternatives.every(isText)
  ) {
    throw invalidInput('alternativeSelectors must be a list of non-empty text');
  }
  const pageAddress = textField(fields, 'pageAddress');
  const selector = textField(fields, 'selector');
  checkAddress(pageAddress);
  if (!isValidSelector(selector)) throw invalidInput('selector is not a valid CSS selector');
  return { pageAddress, selector, alternativeSelectors: alternatives as string[] };
}

@Controller('watches')
@UseGuards(AccessTokenGuard)
export class WatchesController {
  constructor(private readonly watches: WatchesService) {}

  @Post()
  async create(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = readNewWatch(body);
    // After the other checks of the input, and before the limits: a refusal here is not counted.
    if (await addressGuard.refusesAtCreation(new URL(input.pageAddress).hostname)) {
      throw notAllowed('pageAddress is at an address that is not allowed');
    }
    return this.watches.create(request.userId, input);
  }

  // The User's own Watches of any status, newest first. No selector, no alternatives.
  @Get()
  async list(@Req() request: AuthenticatedRequest) {
    const watches = await this.watches.list(request.userId);
    return watches.map((watch) => ({
      id: watch.id,
      pageAddress: watch.pageAddress,
      status: watch.status,
      observedValue: watch.observedValue,
      failureReason: watch.failureReason,
      lastChange: watch.lastChange,
    }));
  }

  @Get(':id')
  async get(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    const watch = await this.watches.find(request.userId, id);
    if (!watch) throw new NotFoundException();
    return {
      id: watch.id,
      status: watch.status,
      observedValue: watch.observedValue,
      failureReason: watch.failureReason,
    };
  }

  // Unknown, not a UUID, someone else's and already deleted all get the same 404.
  @Delete(':id')
  @HttpCode(204)
  async remove(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    if (!(await this.watches.remove(request.userId, id))) throw new NotFoundException();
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

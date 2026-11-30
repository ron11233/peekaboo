import { ArgumentsHost, BadRequestException, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

// The parser's message quotes the body, which can hold a token. This replaces it.
@Catch(BadRequestException)
export class InvalidJsonFilter extends BaseExceptionFilter {
  catch(error: BadRequestException, host: ArgumentsHost) {
    super.catch(
      error.cause instanceof SyntaxError
        ? new BadRequestException('The body is not valid JSON')
        : error,
      host,
    );
  }
}

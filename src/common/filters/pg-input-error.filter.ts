import { ArgumentsHost, Catch, HttpStatus } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';

/* PostgreSQL "invalid datetime format / field out of range" */
const BAD_DATE_CODES = new Set(['22007', '22008']);

/*
 * A date that passes the shape check but is not a real calendar day
 * (e.g. 2026-02-31) used to reach the database and end as a 500. It now
 * answers 400 INVALID_DATE. Every other error keeps the default handling.
 */
@Catch()
export class PgInputErrorFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const code =
      typeof exception === 'object' && exception !== null
        ? (exception as { code?: unknown }).code
        : undefined;

    if (typeof code === 'string' && BAD_DATE_CODES.has(code)) {
      const res = host.switchToHttp().getResponse<Response>();
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'INVALID_DATE',
        message: 'A date in the request is not a valid calendar date.',
        error: 'Bad Request',
        statusCode: HttpStatus.BAD_REQUEST,
      });
      return;
    }

    super.catch(exception, host);
  }
}

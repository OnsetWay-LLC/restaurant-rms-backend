import { Catch, HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

export const BNK_LOCKED_MARKER = 'BNK_RECONCILED_RANGE_LOCKED';

/*
 * The reconciled-range triggers (bnk_guard_reconciled_line / _entry, FR-ACC-020)
 * raise a plain PostgreSQL exception whose message starts with
 * BNK_RECONCILED_RANGE_LOCKED. Without a mapping it surfaces as HTTP 500.
 * This global filter (registered through APP_FILTER in BankingModule, so it also
 * covers journal posting from other modules) turns it into
 * HTTP 423 { code: 'BNK_RECONCILED_RANGE_LOCKED', message }.
 * Every other exception goes through Nest's default handling unchanged.
 */
@Catch()
export class BankLockedRangeFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    /* P2: PostgreSQL 22003 (numeric overflow) is a client error, not a 500 */
    if (!(exception instanceof HttpException) && exception instanceof Error) {
      if ((exception as Error & { code?: string }).code === '22003') {
        super.catch(
          new HttpException(
            {
              code: 'AMOUNT_OUT_OF_RANGE',
              message: 'An amount is out of the allowed range.',
            },
            HttpStatus.UNPROCESSABLE_ENTITY,
          ),
          host,
        );

        return;
      }

      const index = exception.message.indexOf(BNK_LOCKED_MARKER);

      if (index >= 0) {
        const raw = exception.message.slice(index);
        const message = raw.includes(':')
          ? raw.slice(raw.indexOf(':') + 1).trim()
          : 'The bank account is reconciled for this date, reopen the reconciliation first.';

        super.catch(
          new HttpException(
            {
              code: BNK_LOCKED_MARKER,
              message: message.split('\n')[0] ?? message,
            },
            HttpStatus.LOCKED,
          ),
          host,
        );

        return;
      }
    }

    super.catch(exception, host);
  }
}

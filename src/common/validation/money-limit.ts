import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

/*
 * P2: numeric(18,4)-safe upper bound for a single money amount (12 integer
 * digits). Anything above answers 422 AMOUNT_OUT_OF_RANGE instead of a
 * database overflow (HTTP 500) or silently poisoning the totals.
 */
export const MAX_MONEY_AMOUNT = '999999999999.9999';

/* the column limit of numeric(18,4): a SUM of valid amounts must still fit */
export const MAX_MONEY_TOTAL = '99999999999999.9999';

export function amountOutOfRange(
  field: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'AMOUNT_OUT_OF_RANGE',
    message: `${field} must not exceed ${MAX_MONEY_AMOUNT}.`,
    max: MAX_MONEY_AMOUNT,
    ...extra,
  });
}

/* throws 422 AMOUNT_OUT_OF_RANGE when the value is above the limit (or not finite) */
export function assertMoneyInRange(
  value: Decimal.Value | null | undefined,
  field = 'amount',
  extra: Record<string, unknown> = {},
): void {
  if (value === null || value === undefined || value === '') return;

  let amount: Decimal;

  try {
    amount = new Decimal(value);
  } catch {
    return;
  }

  if (!amount.isFinite() || amount.abs().gt(MAX_MONEY_AMOUNT)) {
    throw amountOutOfRange(field, extra);
  }
}

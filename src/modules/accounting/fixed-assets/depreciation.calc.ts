import Decimal from 'decimal.js';

import { addMonths, MAX_DECIMALS } from '../n7/n7.common';

import type { DepreciationMethod } from './fixed-assets.types';

export interface ScheduleInput {
  cost: string;
  salvage_value: string;
  /* accumulated depreciation already posted (adjustments only) */
  opening_accumulated: string;
  /* number of monthly rows to produce */
  months: number;
  /* first day of the first month */
  start_month: string;
  method: DepreciationMethod;
  declining_factor: string;
  /* the seq of the first generated row */
  first_seq: number;
}

export interface ScheduleCalcRow {
  seq: number;
  period_month: string;
  amount: string;
  accumulated_after: string;
  book_value_after: string;
}

/*
 * FR-ACC-023 - monthly schedule. Depreciation starts in the month of the
 * in-service date (full-month convention). The last row takes the exact
 * remainder, so the sum of the rows is always cost - salvage.
 *
 * straight_line:     (cost - salvage - opening) / months, rounded to 4
 *                    decimals (ROUND_HALF_UP).
 * declining_balance: book value * factor / months per month; switches to
 *                    straight line over the remaining months when that is
 *                    larger; never below the salvage value.
 */
export function buildSchedule(input: ScheduleInput): ScheduleCalcRow[] {
  const cost = new Decimal(input.cost);
  const salvage = new Decimal(input.salvage_value);
  const factor = new Decimal(input.declining_factor);
  let accumulated = new Decimal(input.opening_accumulated);
  const depreciable = cost.minus(salvage).minus(accumulated);

  if (input.months < 1 || depreciable.lte(0)) {
    return [];
  }

  const rows: ScheduleCalcRow[] = [];
  const straight = depreciable
    .div(input.months)
    .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP);

  for (let index = 0; index < input.months; index += 1) {
    const bookBefore = cost.minus(accumulated);
    const remaining = bookBefore.minus(salvage);
    let amount: Decimal;

    if (index === input.months - 1) {
      amount = remaining;
    } else if (input.method === 'straight_line') {
      amount = Decimal.min(straight, remaining);
    } else {
      const declining = bookBefore
        .mul(factor)
        .div(input.months)
        .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP);
      /* switch to straight line over the rest when it is larger */
      const rest = remaining
        .div(input.months - index)
        .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP);

      amount = Decimal.min(Decimal.max(declining, rest), remaining);
    }

    accumulated = accumulated.plus(amount);

    rows.push({
      seq: input.first_seq + index,
      period_month: addMonths(input.start_month, index),
      amount: amount.toFixed(MAX_DECIMALS),
      accumulated_after: accumulated.toFixed(MAX_DECIMALS),
      book_value_after: cost.minus(accumulated).toFixed(MAX_DECIMALS),
    });
  }

  /* a zero row (rounding at the salvage floor) is not worth an entry */
  return rows.filter((row) => new Decimal(row.amount).gt(0));
}

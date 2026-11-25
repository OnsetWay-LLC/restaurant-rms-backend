import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import {
  MAX_MONEY_AMOUNT,
  amountOutOfRange,
} from '../../../common/validation/money-limit';

export const MAX_DECIMALS = 4;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export function money(value: string | number | Decimal): string {
  return new Decimal(value)
    .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP)
    .toFixed(MAX_DECIMALS);
}

/* a date column read by pg may be a Date or a string */
export function dateText(value: string | Date): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');

    return `${y}-${m}-${d}`;
  }

  return String(value).slice(0, 10);
}

/* "2026-03" or "2026-03-17" -> "2026-03-01" */
export function monthStart(value: string): string {
  return `${value.slice(0, 7)}-01`;
}

export function monthEnd(monthStartDate: string): string {
  const year = Number(monthStartDate.slice(0, 4));
  const month = Number(monthStartDate.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return `${monthStartDate.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

export function addMonths(monthStartDate: string, count: number): string {
  const year = Number(monthStartDate.slice(0, 4));
  const month = Number(monthStartDate.slice(5, 7)) - 1 + count;
  const next = new Date(Date.UTC(year, month, 1));
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');

  return `${y}-${m}-01`;
}

export function parseAmount(
  value: string | number,
  field: string,
  allowZero = false,
): Decimal {
  let amount: Decimal;

  try {
    amount = new Decimal(value);
  } catch {
    throw invalid('INVALID_AMOUNT', `${field} is not a number.`);
  }

  if (
    !amount.isFinite() ||
    amount.lt(0) ||
    (!allowZero && amount.isZero()) ||
    amount.decimalPlaces() > MAX_DECIMALS
  ) {
    throw invalid(
      'INVALID_AMOUNT',
      `${field} must be a ${allowZero ? 'non-negative' : 'positive'} amount with at most 4 decimals.`,
    );
  }

  if (amount.gt(MAX_MONEY_AMOUNT)) {
    throw amountOutOfRange(field);
  }

  return amount;
}

export function invalid(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

export function pageOf(
  page?: number,
  limit?: number,
): { page: number; limit: number; offset: number } {
  const p = page && page > 0 ? page : 1;
  const l = limit && limit > 0 ? Math.min(limit, 200) : 50;

  return { page: p, limit: l, offset: (p - 1) * l };
}

/*
 * A uuid list as a Postgres array literal for `= ANY(?::uuid[])`. knex expands
 * a JS array binding into "?, ?, ?", so the literal is passed as one string.
 * The ids always come from the database or a validated uuid, never free text.
 */
export function pgUuidArray(ids: string[]): string {
  return `{${ids.filter((id) => /^[0-9a-fA-F-]{36}$/.test(id)).join(',')}}`;
}

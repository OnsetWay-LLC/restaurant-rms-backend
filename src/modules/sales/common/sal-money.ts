import Decimal from 'decimal.js';

import { assertMoneyInRange } from '../../../common/validation/money-limit';

export const ZERO = new Decimal(0);

/* money is stored with 4 decimals (BR-SAL-12: ROUND_HALF_UP) */
export function d4(value: Decimal.Value): Decimal {
  return new Decimal(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

export function s4(value: Decimal.Value): string {
  return d4(value).toFixed(4);
}

/* P2: a user-typed amount: 422 AMOUNT_OUT_OF_RANGE above the numeric(18,4)-safe limit */
export function s4Limited(value: Decimal.Value): string {
  assertMoneyInRange(value, 'amount');

  return s4(value);
}

/* document totals are rounded once, to the fils */
export function d3(value: Decimal.Value): Decimal {
  return new Decimal(value).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
}

export function dec(value: Decimal.Value | null | undefined): Decimal {
  return new Decimal(value ?? 0);
}

/* YYYY-MM-DD of a date coming back from pg (Date or string) */
export function ymd(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);

  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');

  return `${value.getFullYear()}-${month}-${day}`;
}

export function todayYmd(): string {
  return ymd(new Date());
}

/* adds whole days to a YYYY-MM-DD date (UTC arithmetic, no DST drift) */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const result = new Date(Date.UTC(y, m - 1, d + days));

  return result.toISOString().slice(0, 10);
}

/* adds months, clamping the day (31 Jan + 1 month = 28/29 Feb) */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const total = m - 1 + months;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

  return new Date(Date.UTC(year, month, Math.min(d, last)))
    .toISOString()
    .slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);

  return Math.round(
    (Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000,
  );
}

/* months from `from` to `to`, counted by calendar dates */
export function monthsBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  let months = (ty - fy) * 12 + (tm - fm);

  if (td < fd) months -= 1;

  return months;
}

export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));

  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

import Decimal from 'decimal.js';

import type { DueDateRule, PenaltyRule } from './tax-engine.types';

/*
 * T2_TAX_RETURN: filing helpers that need no database: the tax periods
 * of a year, the due date by the template's rule, and the late-payment
 * estimate. Dates are plain YYYY-MM-DD strings, calendar maths in UTC.
 */

const DAY_MS = 86_400_000;

interface Ymd {
  y: number;
  m: number;
  d: number;
}

function parse(date: string): Ymd {
  const [y, m, d] = date.split('-').map(Number);

  return { y, m, d };
}

const pad = (n: number): string => String(n).padStart(2, '0');
const iso = (v: Ymd): string =>
  `${String(v.y).padStart(4, '0')}-${pad(v.m)}-${pad(v.d)}`;
const daysIn = (y: number, m: number): number =>
  new Date(Date.UTC(y, m, 0)).getUTCDate();

function addMonths(v: Ymd, months: number): Ymd {
  const total = v.y * 12 + (v.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;

  return { y, m, d: Math.min(v.d, daysIn(y, m)) };
}

export function addDays(date: string, days: number): string {
  const t =
    Date.UTC(parse(date).y, parse(date).m - 1, parse(date).d) + days * DAY_MS;

  return new Date(t).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const a = parse(from);
  const b = parse(to);

  return Math.round(
    (Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / DAY_MS,
  );
}

/* the due date of a return for the period ending `periodTo` */
export function dueDateOf(rule: DueDateRule, periodTo: string): string {
  const end = parse(periodTo);

  switch (rule.type) {
    case 'days_after_period_end':
      return addDays(periodTo, rule.days ?? 0);
    case 'months_after_same_day': {
      const target = addMonths(end, rule.months ?? 1);

      return iso(target);
    }
    default: {
      const first = addMonths({ y: end.y, m: end.m, d: 1 }, rule.months ?? 1);

      return iso({ y: first.y, m: first.m, d: daysIn(first.y, first.m) });
    }
  }
}

export interface PeriodSlot {
  from: string;
  to: string;
  due_date: string;
}

/*
 * The periods of `months` months that touch the calendar year, aligned
 * on the owner's period start date (or 1 January when none is set).
 */
export function periodsOfYear(
  year: number,
  months: number,
  anchorStart: string | null,
  rule: DueDateRule,
): PeriodSlot[] {
  const anchor = anchorStart ? parse(anchorStart) : { y: year, m: 1, d: 1 };
  const anchorIndex = anchor.y * 12 + (anchor.m - 1);
  /* index (in months) of the first period start at or before 1 January of the year */
  const yearStart = year * 12;
  const offset = Math.floor((yearStart - anchorIndex) / months) * months;
  let startIndex = anchorIndex + offset;
  const out: PeriodSlot[] = [];

  while (startIndex < (year + 1) * 12) {
    const from = {
      y: Math.floor(startIndex / 12),
      m: (startIndex % 12) + 1,
      d: 1,
    };
    const next = addMonths(from, months);
    const to = iso({ y: next.y, m: next.m, d: 1 });
    const last = addDays(to, -1);

    if (parse(last).y >= year) {
      out.push({ from: iso(from), to: last, due_date: dueDateOf(rule, last) });
    }

    startIndex += months;
  }

  return out;
}

export interface LatePenalty {
  days_late: number;
  weeks_late: number;
  amount: string;
  rate_per_week: string;
  source: string | null;
}

/* fine for paying / filing after the due date: rate × tax due × (weeks or part of a week late), capped when the rule says so */
export function latePenalty(
  rule: PenaltyRule | null,
  taxDue: Decimal.Value,
  dueDate: string,
  asOf: string,
): LatePenalty | null {
  if (!rule) return null;

  const late = Math.max(0, daysBetween(dueDate, asOf));
  const weeks = Math.ceil(late / 7);
  const due = Decimal.max(new Decimal(taxDue), 0);
  let amount = due.times(rule.rate_per_week).times(weeks);

  if (rule.max_fraction !== null)
    amount = Decimal.min(amount, due.times(rule.max_fraction));

  return {
    days_late: late,
    weeks_late: weeks,
    amount: amount.toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toFixed(3),
    rate_per_week: rule.rate_per_week,
    source: rule.source,
  };
}

/* periods overlap */
export const overlaps = (
  aFrom: string,
  aTo: string,
  bFrom: string,
  bTo: string,
): boolean => aFrom <= bTo && bFrom <= aTo;

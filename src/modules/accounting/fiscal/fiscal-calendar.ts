/*
 * FR-ACC-025 — fiscal calendar helpers. Dates are 'YYYY-MM-DD' strings
 * (pg DATE is parsed as a string, see database.module.ts).
 */
export interface PeriodRange {
  fiscal_year: number;
  period_number: number;
  start_date: string;
  end_date: string;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/*
 * month is 1..12; month 13 rolls into the next year.
 */
function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function normalizeMonth(
  year: number,
  month: number,
): { year: number; month: number } {
  const index = year * 12 + (month - 1);

  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

function monthRange(
  year: number,
  month: number,
): { start_date: string; end_date: string } {
  const normalized = normalizeMonth(year, month);
  const lastDay = lastDayOfMonth(normalized.year, normalized.month);

  return {
    start_date: `${pad(normalized.year, 4)}-${pad(normalized.month)}-01`,
    end_date: `${pad(normalized.year, 4)}-${pad(normalized.month)}-${pad(lastDay)}`,
  };
}

export function parseDateParts(date: string): {
  year: number;
  month: number;
  day: number;
} {
  const [year, month, day] = date.split('-').map(Number);

  return { year, month, day };
}

/*
 * A real calendar date in 'YYYY-MM-DD' form.
 */
export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }

  const { year, month, day } = parseDateParts(date);

  return (
    month >= 1 && month <= 12 && day >= 1 && day <= lastDayOfMonth(year, month)
  );
}

/*
 * `fiscal_year` is the calendar year in which the fiscal year starts.
 */
export function fiscalYearOf(date: string, startMonth: number): number {
  const { year, month } = parseDateParts(date);

  return month >= startMonth ? year : year - 1;
}

export function fiscalYearPeriods(
  fiscalYear: number,
  startMonth: number,
): PeriodRange[] {
  return Array.from({ length: 12 }, (_, index) => ({
    fiscal_year: fiscalYear,
    period_number: index + 1,
    ...monthRange(fiscalYear, startMonth + index),
  }));
}

export function periodForDate(date: string, startMonth: number): PeriodRange {
  const { month } = parseDateParts(date);
  const fiscalYear = fiscalYearOf(date, startMonth);
  const periodNumber = ((month - startMonth + 12) % 12) + 1;

  return {
    fiscal_year: fiscalYear,
    period_number: periodNumber,
    ...monthRange(fiscalYear, startMonth + periodNumber - 1),
  };
}

/*
 * Team lead decision: a period stays editable until the end of the
 * month that is `graceMonths` after the period's month.
 * Example: January + 2 months → editable until 31 March.
 */
export function editableUntil(endDate: string, graceMonths: number): string {
  const { year, month } = parseDateParts(endDate);

  return monthRange(year, month + graceMonths).end_date;
}

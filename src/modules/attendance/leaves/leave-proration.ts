import Decimal from 'decimal.js';

/*
 * FR-ATT-018 / BR-ATT-28 — the yearly entitlement of an employee hired
 * during the year is pro-rated by the calendar days left from the hire
 * date to December 31 (inclusive), rounded to the nearest half day.
 * Hired on or before January 1 (or in an earlier year) = the full days;
 * hired after the year = nothing. 1 July of a 30-day type = 15 days.
 */
export function prorateEntitlement(
  annualDays: Decimal.Value,
  hireDate: string | null,
  year: number,
): Decimal {
  const annual = new Decimal(annualDays);

  if (!hireDate) return annual;

  const hireYear = Number(hireDate.slice(0, 4));

  if (hireYear < year) return annual;
  if (hireYear > year) return new Decimal(0);

  const start = Date.UTC(
    year,
    Number(hireDate.slice(5, 7)) - 1,
    Number(hireDate.slice(8, 10)),
  );
  const yearStart = Date.UTC(year, 0, 1);
  const yearEnd = Date.UTC(year, 11, 31);
  const dayMs = 86_400_000;
  const totalDays = Math.round((yearEnd - yearStart) / dayMs) + 1;
  const remainingDays = Math.round((yearEnd - start) / dayMs) + 1;

  if (remainingDays >= totalDays) return annual;

  return annual
    .times(remainingDays)
    .dividedBy(totalDays)
    .times(2)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .dividedBy(2);
}

/* Small date helpers for the dashboard. Days are YYYY-MM-DD strings. */

export type Granularity = 'hour' | 'day' | 'month';

export interface DayRange {
  from: string;
  to: string;
}

const DAY_MS = 86400000;
const PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isRealDate(value: string): boolean {
  const match = PATTERN.exec(value);

  if (!match) return false;

  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(ms);

  return date.toISOString().slice(0, 10) === value;
}

const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function addDays(day: string, days: number): string {
  return toDay(toMs(day) + days * DAY_MS);
}

/* inclusive number of days */
export function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS) + 1;
}

export const monthOf = (day: string): string => day.slice(0, 7);

export function addMonths(month: string, count: number): string {
  const [year, mon] = month.split('-').map(Number);
  const index = year * 12 + (mon - 1) + count;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;

  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
}

export function daysInMonth(month: string): number {
  const [year, mon] = month.split('-').map(Number);

  return new Date(Date.UTC(year, mon, 0)).getUTCDate();
}

export function granularityOf(range: DayRange): Granularity {
  const days = daysBetween(range.from, range.to);

  if (days <= 1) return 'hour';

  return days <= 45 ? 'day' : 'month';
}

/* compare: previous_period (default) | yesterday | last_week | none */
export function previousRange(
  range: DayRange,
  compare: string,
): DayRange | null {
  if (compare === 'none') return null;

  if (compare === 'yesterday') {
    return { from: addDays(range.from, -1), to: addDays(range.to, -1) };
  }

  if (compare === 'last_week') {
    return { from: addDays(range.from, -7), to: addDays(range.to, -7) };
  }

  const sameMonth = monthOf(range.from) === monthOf(range.to);

  if (sameMonth && range.from.endsWith('-01')) {
    /* month to date: same number of days from the start of last month */
    const previous = addMonths(monthOf(range.from), -1);
    const days = daysBetween(range.from, range.to);
    const last = Math.min(days, daysInMonth(previous));

    return {
      from: `${previous}-01`,
      to: `${previous}-${String(last).padStart(2, '0')}`,
    };
  }

  const length = daysBetween(range.from, range.to);

  return { from: addDays(range.from, -length), to: addDays(range.from, -1) };
}

/* the bucket keys of a period: hour = YYYY-MM-DDTHH, day = date, month = YYYY-MM */
export function bucketKeys(
  start: string,
  granularity: Granularity,
  count: number,
): string[] {
  if (granularity === 'hour') {
    return Array.from(
      { length: 24 },
      (_, hour) => `${start}T${String(hour).padStart(2, '0')}`,
    );
  }

  if (granularity === 'day') {
    return Array.from({ length: count }, (_, i) => addDays(start, i));
  }

  const first = monthOf(start);

  return Array.from({ length: count }, (_, i) => addMonths(first, i));
}

export function bucketCount(range: DayRange, granularity: Granularity): number {
  if (granularity === 'hour') return 24;

  if (granularity === 'day') return daysBetween(range.from, range.to);

  const [fy, fm] = monthOf(range.from).split('-').map(Number);
  const [ty, tm] = monthOf(range.to).split('-').map(Number);

  return (ty - fy) * 12 + (tm - fm) + 1;
}

export function bucketAt(key: string, offset: string): string {
  if (key.includes('T')) return `${key}:00:00${offset}`;

  if (key.length === 7) return `${key}-01T00:00:00${offset}`;

  return `${key}T00:00:00${offset}`;
}

/* "+03:00" for an IANA zone, now */
export function offsetOf(zone: string): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'longOffset',
    })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value;

    if (!part || part === 'GMT') return '+00:00';

    return part.replace('GMT', '');
  } catch {
    return '+00:00';
  }
}

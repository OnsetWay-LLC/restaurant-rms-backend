export interface LocalTime {
  /* YYYY-MM-DD in the branch time zone */
  date: string;
  /* 0 = Sunday ... 6 = Saturday */
  dow: number;
  /* minutes since local midnight */
  minutes: number;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/*
 * BR-PRM-01 — every time condition is read in the branch time zone, not the
 * server's. An unknown zone name falls back to UTC rather than failing a sale.
 */
export function localTime(now: Date, timezone: string): LocalTime {
  let formatter: Intl.DateTimeFormat;

  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
  }

  const parts: Record<string, string> = {};

  for (const part of formatter.formatToParts(now)) {
    parts[part.type] = part.value;
  }

  const hour = Number(parts.hour) % 24;

  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    dow: WEEKDAYS[parts.weekday] ?? 0,
    minutes: hour * 60 + Number(parts.minute),
  };
}

export function parseHm(value: string): number {
  const [h, m] = value.split(':');

  return Number(h) * 60 + Number(m ?? '0');
}

/* weekday (0-6) of a YYYY-MM-DD date */
export function weekdayOf(date: string): number {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

/*
 * A window with end <= start crosses midnight (07:00-02:00); start == end
 * means the whole day.
 */
export function inWindow(
  local: LocalTime,
  windowDow: number,
  start: string,
  end: string,
): boolean {
  const from = parseHm(start);
  const to = parseHm(end);

  if (from === to) return local.dow === windowDow;

  if (to > from) {
    return (
      local.dow === windowDow && local.minutes >= from && local.minutes < to
    );
  }

  const previousDay = (local.dow + 6) % 7;

  return (
    (local.dow === windowDow && local.minutes >= from) ||
    (previousDay === windowDow && local.minutes < to)
  );
}

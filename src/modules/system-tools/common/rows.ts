export type Row = Record<string, unknown>;

export function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* "a.b.c" lookup inside a row */
export function getPath(row: Row, path: string): unknown {
  if (!path.includes('.')) {
    return row[path];
  }

  let current: unknown = row;

  for (const part of path.split('.')) {
    if (!isRecord(current)) {
      return undefined;
    }

    current = current[part];
  }

  return current;
}

export interface UnwrappedPage {
  items: Row[];
  total: number | null;
}

/* services answer { items, total, page, limit } (or a bare array) */
export function unwrapItems(result: unknown): UnwrappedPage {
  if (Array.isArray(result)) {
    return { items: result.filter(isRecord), total: result.length };
  }

  if (isRecord(result)) {
    const items = Array.isArray(result.items)
      ? result.items.filter(isRecord)
      : [];
    const total = typeof result.total === 'number' ? result.total : null;

    return { items, total };
  }

  return { items: [], total: null };
}

/* date as YYYY-MM-DD, whatever the service returned */
export function dateOnly(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? null
      : value.toISOString().slice(0, 10);
  }

  if (typeof value === 'string' && value.length >= 10) {
    return value.slice(0, 10);
  }

  return null;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));

  return date.toISOString().slice(0, 10);
}

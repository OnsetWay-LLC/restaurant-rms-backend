import { unwrapItems, addDays, todayIso } from '../../common/rows';
import type { Row } from '../../common/rows';
import type {
  ExportColumn,
  ExportContext,
  ExportFilterDoc,
  PagedRows,
} from '../export.types';
import type { Type } from '@nestjs/common';

export function col(
  key: string,
  header: string,
  header_ar: string,
  type?: ExportColumn['type'],
  extra: Partial<ExportColumn> = {},
): ExportColumn {
  return { key, header, header_ar, type, ...extra };
}

export function fd(
  name: string,
  type: ExportFilterDoc['type'],
  description: string,
  required = false,
): ExportFilterDoc {
  return { name, type, description, required };
}

export const BRANCH_FILTER = fd(
  'branch_id',
  'uuid',
  'One branch (inside your scope).',
);
export const FROM_FILTER = fd(
  'from',
  'date',
  'YYYY-MM-DD, start of the period.',
);
export const TO_FILTER = fd('to', 'date', 'YYYY-MM-DD, end of the period.');

const MAX_DAYS = 93;

export interface DayQuery {
  business_date?: string;
  limit?: number;
}

/*
 * POS lists answer one business day (max 200 rows, no paging). The export
 * walks the days of from..to (default: the last 7 days, max 93 days) and
 * flags the file as partial when a day hits the 200 row cap.
 */
export async function collectByDay<Q extends DayQuery>(
  ctx: ExportContext,
  dto: Type<Q>,
  filters: Record<string, string>,
  fetch: (query: Q) => Promise<unknown>,
): Promise<PagedRows> {
  const single = filters.business_date;
  const to = single ?? filters.to ?? todayIso();
  const from = single ?? filters.from ?? addDays(to, -6);
  const query = await ctx.query(dto, filters, { limit: 200 });
  const rows: Row[] = [];
  let truncated = false;
  let day = from;
  let count = 0;

  while (day <= to && count < MAX_DAYS) {
    query.business_date = day;

    const { items } = unwrapItems(await fetch(query));

    rows.push(...items);

    if (items.length >= 200) {
      truncated = true;
    }

    day = addDays(day, 1);
    count += 1;
  }

  if (day <= to) {
    truncated = true;
  }

  return { rows, truncated };
}

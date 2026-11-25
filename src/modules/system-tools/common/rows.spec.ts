import { collectByDay } from '../export/exporters/helpers';
import type { ExportContext } from '../export/export.types';

import { addDays, getPath, unwrapItems } from './rows';

describe('rows helpers', () => {
  it('unwraps pages and arrays', () => {
    expect(unwrapItems({ items: [{ a: 1 }, 5], total: 7 })).toEqual({
      items: [{ a: 1 }],
      total: 7,
    });
    expect(unwrapItems([{ a: 1 }])).toEqual({ items: [{ a: 1 }], total: 1 });
    expect(unwrapItems('x')).toEqual({ items: [], total: null });
  });

  it('reads nested paths and adds days', () => {
    expect(getPath({ a: { b: 3 } }, 'a.b')).toBe(3);
    expect(getPath({ a: 1 }, 'a.b')).toBe(undefined);
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});

class FakeDto {
  business_date?: string;
  limit?: number;
}

describe('collectByDay', () => {
  const ctx = {
    query: (_dto: unknown, _raw: unknown, over: Record<string, unknown>) =>
      Promise.resolve(Object.assign(new FakeDto(), over)),
  } as unknown as ExportContext;

  it('walks every day of the range', async () => {
    const days: string[] = [];
    const result = await collectByDay(
      ctx,
      FakeDto,
      { from: '2026-10-30', to: '2026-11-01' },
      (query) => {
        days.push(query.business_date ?? '');

        return Promise.resolve({ items: [{ d: query.business_date }] });
      },
    );

    expect(days).toEqual(['2026-10-30', '2026-10-31', '2026-11-01']);
    expect(result.rows.length).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it('flags a day that hits the 200 row cap', async () => {
    const result = await collectByDay(
      ctx,
      FakeDto,
      { business_date: '2026-11-01' },
      () => Promise.resolve({ items: new Array<unknown>(200).fill({ x: 1 }) }),
    );

    expect(result.truncated).toBe(true);
  });
});

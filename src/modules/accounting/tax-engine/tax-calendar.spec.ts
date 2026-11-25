import { dueDateOf, latePenalty, periodsOfYear } from './tax-calendar';

describe('tax calendar', () => {
  it('due date: end of the month after the period', () => {
    const rule = { type: 'end_of_month_after' as const, months: 1 };

    expect(dueDateOf(rule, '2026-02-28')).toBe('2026-03-31');
    expect(dueDateOf(rule, '2026-12-31')).toBe('2027-01-31');
    expect(dueDateOf(rule, '2026-01-31')).toBe('2026-02-28');
    expect(
      dueDateOf({ type: 'end_of_month_after', months: 2 }, '2026-11-30'),
    ).toBe('2027-01-31');
  });

  it('due date: days after, and same day of a later month (clamped)', () => {
    expect(
      dueDateOf({ type: 'days_after_period_end', days: 30 }, '2026-02-28'),
    ).toBe('2026-03-30');
    expect(
      dueDateOf({ type: 'months_after_same_day', months: 1 }, '2026-01-31'),
    ).toBe('2026-02-28');
    expect(
      dueDateOf({ type: 'months_after_same_day', months: 1 }, '2026-08-31'),
    ).toBe('2026-09-30');
  });

  it('two-month periods from January, with due dates', () => {
    const p = periodsOfYear(2026, 2, '2026-01-01', {
      type: 'end_of_month_after',
      months: 1,
    });

    expect(p).toHaveLength(6);
    expect(p[0]).toEqual({
      from: '2026-01-01',
      to: '2026-02-28',
      due_date: '2026-03-31',
    });
    expect(p[5]).toEqual({
      from: '2026-11-01',
      to: '2026-12-31',
      due_date: '2027-01-31',
    });
  });

  it('periods aligned on an owner start date (Dec-Jan) cover the year', () => {
    const p = periodsOfYear(2026, 2, '2025-12-01', {
      type: 'end_of_month_after',
      months: 1,
    });

    expect(p[0]).toEqual({
      from: '2025-12-01',
      to: '2026-01-31',
      due_date: '2026-02-28',
    });
    expect(p[p.length - 1].to).toBe('2027-01-31');
    expect(p).toHaveLength(7);
  });

  it('monthly periods and no anchor', () => {
    const p = periodsOfYear(2026, 1, null, {
      type: 'end_of_month_after',
      months: 1,
    });

    expect(p).toHaveLength(12);
    expect(p[1].to).toBe('2026-02-28');
  });

  it('late fine: 4 per thousand per week or part of a week', () => {
    const rule = { rate_per_week: '0.004', max_fraction: null, source: null };

    expect(latePenalty(rule, '1000', '2026-03-31', '2026-03-31')?.amount).toBe(
      '0.000',
    );
    expect(
      latePenalty(rule, '1000', '2026-03-31', '2026-04-01')?.weeks_late,
    ).toBe(1);
    expect(latePenalty(rule, '1000', '2026-03-31', '2026-04-01')?.amount).toBe(
      '4.000',
    );
    expect(
      latePenalty(rule, '1000', '2026-03-31', '2026-04-07')?.weeks_late,
    ).toBe(1);
    expect(latePenalty(rule, '1000', '2026-03-31', '2026-04-09')?.amount).toBe(
      '8.000',
    );
    expect(
      latePenalty(
        { ...rule, max_fraction: '0.01' },
        '1000',
        '2026-03-31',
        '2026-06-30',
      )?.amount,
    ).toBe('10.000');
    expect(latePenalty(null, '1000', '2026-03-31', '2026-06-30')).toBeNull();
  });
});

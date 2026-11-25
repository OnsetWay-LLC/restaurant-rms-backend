import Decimal from 'decimal.js';

export interface ScheduleItem {
  installment_number: number;
  due_month: string;
  expected_amount: string;
}

export const MAX_SCHEDULE_LINES = 60;

export function addMonthsTo(monthStart: string, count: number): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + count);

  return d.toISOString().slice(0, 10);
}

/*
 * BR-ADV-06 — equal installments, the rounding remainder goes to the last
 * one so the sum is exactly the amount.
 */
export function buildEqualSchedule(
  amount: Decimal,
  count: number,
  firstDue: string,
  startNumber: number,
): ScheduleItem[] {
  const installment = amount
    .dividedBy(count)
    .toDecimalPlaces(4, Decimal.ROUND_DOWN);
  const last = amount.minus(installment.times(count - 1));

  return Array.from({ length: count }, (_, index) => ({
    installment_number: startNumber + index,
    due_month: addMonthsTo(firstDue, index),
    expected_amount: (index === count - 1 ? last : installment).toFixed(4),
  }));
}

/*
 * FR-ADV-006 — projected schedule of a "percent of salary" plan: percent% of
 * the salary each month until the amount is covered, the last installment
 * is the remainder. The payroll recomputes the real installment from that
 * month's salary; this projection is what the dashboards show. Returns
 * null when the plan would need more than MAX_SCHEDULE_LINES months or the
 * installment rounds to zero.
 */
export function buildPercentSchedule(
  amount: Decimal,
  percent: Decimal,
  monthlySalary: Decimal,
  firstDue: string,
  startNumber: number,
): ScheduleItem[] | null {
  const installment = monthlySalary
    .times(percent)
    .dividedBy(100)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  if (installment.lessThanOrEqualTo(0)) return null;

  const count = amount.dividedBy(installment).ceil().toNumber();

  if (count < 1 || count > MAX_SCHEDULE_LINES) return null;

  const items: ScheduleItem[] = [];
  let left = amount;

  for (let index = 0; index < count; index += 1) {
    const take = Decimal.min(installment, left);

    items.push({
      installment_number: startNumber + index,
      due_month: addMonthsTo(firstDue, index),
      expected_amount: take.toFixed(4),
    });
    left = left.minus(take);
  }

  return items;
}

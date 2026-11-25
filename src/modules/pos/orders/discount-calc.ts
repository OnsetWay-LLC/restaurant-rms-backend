import type { Knex } from 'knex';

import type { PosPromotionsService } from './pos-promotions.service';
import { syncVipDiscount } from './vip-discount';

const APP = 'app';

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

interface CalcLine {
  id: string;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
}

export interface CalcDiscount {
  id: string;
  line_id: string | null;
  kind: string;
  value: string;
}

export function lineGross(line: CalcLine): number {
  return round3(
    (Number(line.unit_price) + Number(line.modifiers_total)) *
      Number(line.quantity),
  );
}

/*
 * Spreads every active discount over the active lines and writes the result:
 * pos_order_discount_lines, pos_order_discounts.amount and
 * pos_order_lines.discount_amount. Discounts are applied in the order they
 * were given; a percent is taken from the line's original value, an amount
 * is shared in proportion to the remaining value, and nothing ever takes a
 * line below zero. Runs inside the order lock after every change.
 */
export async function recalcDiscounts(
  trx: Knex.Transaction,
  orderId: string,
  promotions?: PosPromotionsService,
): Promise<void> {
  const decision = promotions ? await promotions.sync(trx, orderId) : null;

  await syncVipDiscount(trx, orderId, decision?.vip ?? null);

  const lines = await trx('pos_order_lines')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'active' })
    .orderBy('line_no')
    .select<CalcLine[]>('id', 'quantity', 'unit_price', 'modifiers_total');
  const discounts = await trx('pos_order_discounts')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'active' })
    .orderBy([{ column: 'created_at' }, { column: 'id' }])
    .select<CalcDiscount[]>('id', 'line_id', 'kind', 'value');

  await trx('pos_order_discount_lines')
    .withSchema(APP)
    .whereIn(
      'discount_id',
      trx('pos_order_discounts')
        .withSchema(APP)
        .where({ order_id: orderId })
        .select('id'),
    )
    .delete();

  const gross = new Map<string, number>();
  const remaining = new Map<string, number>();

  for (const line of lines) {
    gross.set(line.id, lineGross(line));
    remaining.set(line.id, lineGross(line));
  }

  for (const discount of discounts) {
    const targets = discount.line_id
      ? lines.filter((l) => l.id === discount.line_id)
      : lines;
    const allocations: { line_id: string; amount: number }[] = [];

    if (discount.kind === 'percent') {
      for (const line of targets) {
        const amount = Math.min(
          round3((gross.get(line.id) ?? 0) * (Number(discount.value) / 100)),
          remaining.get(line.id) ?? 0,
        );

        allocations.push({ line_id: line.id, amount });
      }
    } else {
      const base = targets.reduce(
        (sum, l) => sum + (remaining.get(l.id) ?? 0),
        0,
      );
      const total = Math.min(Number(discount.value), base);
      let given = 0;

      targets.forEach((line, index) => {
        const isLast = index === targets.length - 1;
        const share = isLast
          ? round3(total - given)
          : round3(
              base === 0 ? 0 : (total * (remaining.get(line.id) ?? 0)) / base,
            );

        given = round3(given + share);
        allocations.push({ line_id: line.id, amount: share });
      });
    }

    const positive = allocations.filter((a) => a.amount > 0);

    if (positive.length > 0) {
      await trx('pos_order_discount_lines')
        .withSchema(APP)
        .insert(
          positive.map((a) => ({
            discount_id: discount.id,
            line_id: a.line_id,
            amount: a.amount,
          })),
        );
    }

    for (const a of positive) {
      remaining.set(
        a.line_id,
        round3((remaining.get(a.line_id) ?? 0) - a.amount),
      );
    }

    await trx('pos_order_discounts')
      .withSchema(APP)
      .where({ id: discount.id })
      .update({ amount: round3(positive.reduce((s, a) => s + a.amount, 0)) });
  }

  for (const line of lines) {
    await trx('pos_order_lines')
      .withSchema(APP)
      .where({ id: line.id })
      .update({
        discount_amount: round3(
          (gross.get(line.id) ?? 0) - (remaining.get(line.id) ?? 0),
        ),
      });
  }
}

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface PointsGrantInput {
  promotion_id: string;
  promotion_code: string;
  kind: 'points_multiplier' | 'bonus_points';
  value: string;
}

export interface OrderPromoPoints {
  /* 1 when no promotion multiplies the points; several multipliers: the highest wins */
  multiplier: Decimal;
  bonus_points: number;
  promotion_codes: string[];
}

/*
 * FR-PRM-011 - the points effects of the promotions of an order, stored beside
 * the applications (pending while the bill is open, committed when it is
 * frozen, reversed with the applications). LOY reads them when it earns the
 * points of the invoice (loyalty/points/earn.service.ts).
 */
export async function replacePendingGrants(
  trx: Knex.Transaction,
  orderId: string,
  grants: PointsGrantInput[],
): Promise<void> {
  await trx('prm_points_grants')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'pending' })
    .del();

  if (grants.length === 0) return;

  await trx('prm_points_grants')
    .withSchema(APP)
    .insert(
      grants.map((g) => ({
        order_id: orderId,
        promotion_id: g.promotion_id,
        promotion_code: g.promotion_code,
        kind: g.kind,
        value: new Decimal(g.value).toFixed(4),
        status: 'pending',
      })),
    );
}

export async function commitGrants(
  trx: Knex.Transaction,
  orderId: string,
): Promise<void> {
  await trx('prm_points_grants')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'pending' })
    .update({ status: 'committed', committed_at: trx.fn.now() });
}

export async function reverseGrants(
  trx: Knex.Transaction,
  orderId: string,
): Promise<void> {
  await trx('prm_points_grants')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'pending' })
    .del();
  await trx('prm_points_grants')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'committed' })
    .update({ status: 'reversed', reversed_at: trx.fn.now() });
}

export async function promoPointsOfOrder(
  db: Db,
  orderId: string,
): Promise<OrderPromoPoints> {
  const rows = await db('prm_points_grants')
    .withSchema(APP)
    .where({ order_id: orderId })
    .whereIn('status', ['pending', 'committed'])
    .select<{ promotion_code: string; kind: string; value: string }[]>(
      'promotion_code',
      'kind',
      'value',
    );
  let multiplier = new Decimal(1);
  let bonus = new Decimal(0);
  const codes = new Set<string>();

  for (const row of rows) {
    const value = new Decimal(row.value);

    if (row.kind === 'points_multiplier') {
      if (value.gt(multiplier)) multiplier = value;
      codes.add(row.promotion_code);
    } else if (row.kind === 'bonus_points') {
      bonus = bonus.plus(value);
      codes.add(row.promotion_code);
    }
  }

  return {
    multiplier,
    bonus_points: bonus.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber(),
    promotion_codes: [...codes],
  };
}

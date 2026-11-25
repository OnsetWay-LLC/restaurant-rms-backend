import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { PromoVipDecision } from './pos-promotions.service';

const APP = 'app';

interface OrderLite {
  id: string;
  customer_id: string | null;
  payable_total: string | null;
  status: string;
  opened_by: string;
}

interface PolicyRow {
  discount_type: string;
  discount_value: string;
  max_discount_amount: string | null;
  stackable: boolean;
}

/*
 * CRM VIP automatic discount (source vip_auto). Keeps exactly one active
 * vip_auto row on the order that matches the customer's current tier:
 *  - no customer, no tier or no policy -> the row is removed;
 *  - a policy that is not stackable steps aside while another discount is on
 *    the order (and comes back when that one is removed);
 *  - a percentage with a cap is turned into a fixed amount once the cap bites.
 * With a promotion decision (PRM, prm_settings.vip_precedence) `suppress`
 * removes the row and promotion rows no longer count as "another discount".
 * It needs no manager approval. Once the first payment froze the bill nothing
 * changes. Runs inside the order lock, before the discounts are spread.
 */
export async function syncVipDiscount(
  trx: Knex.Transaction,
  orderId: string,
  promo: PromoVipDecision | null = null,
): Promise<void> {
  const order = await trx('pos_orders')
    .withSchema(APP)
    .where({ id: orderId })
    .select<OrderLite[]>(
      'id',
      'customer_id',
      'payable_total',
      'status',
      'opened_by',
    )
    .first();

  if (!order || order.payable_total !== null) return;

  const existing = await trx('pos_order_discounts')
    .withSchema(APP)
    .where({ order_id: orderId, source: 'vip_auto', status: 'active' })
    .select<{ id: string; kind: string; value: string }[]>(
      'id',
      'kind',
      'value',
    );
  const remove = async () => {
    if (existing.length === 0) return;

    await trx('pos_order_discounts')
      .withSchema(APP)
      .whereIn(
        'id',
        existing.map((e) => e.id),
      )
      .update({
        status: 'removed',
        removed_at: new Date(),
        removed_by: order.opened_by,
      });
  };

  if (!order.customer_id) return remove();

  /* PRM decided the VIP discount must not stack with the promotions */
  if (promo?.suppress) return remove();

  const policy = await trx('crm_customer_vip_status as s')
    .withSchema(APP)
    .join('crm_vip_discount_policies as p', 'p.tier_id', 's.tier_id')
    .where('s.customer_id', order.customer_id)
    .select<PolicyRow[]>(
      'p.discount_type',
      'p.discount_value',
      'p.max_discount_amount',
      'p.stackable',
    )
    .first();

  if (!policy) return remove();

  if (!policy.stackable) {
    const others = await trx('pos_order_discounts')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .whereNot({ source: 'vip_auto' })
      /* when the promotion engine decided, its rows do not make VIP step aside */
      .modify((q) => {
        if (promo) void q.whereNot({ source: 'promotion' });
      })
      .select<{ id: string }[]>('id')
      .first();

    if (others) return remove();
  }

  const gross = await trx('pos_order_lines')
    .withSchema(APP)
    .where({ order_id: orderId, status: 'active' })
    .select<{ total: string | null }[]>(
      trx.raw(
        '(SUM((unit_price + modifiers_total) * quantity))::text AS total',
      ),
    )
    .first();
  const base = new Decimal(gross?.total ?? 0);

  if (base.lte(0)) return remove();

  let kind = policy.discount_type === 'percentage' ? 'percent' : 'amount';
  let value = new Decimal(policy.discount_value);

  if (policy.max_discount_amount) {
    const cap = new Decimal(policy.max_discount_amount);
    const estimate = kind === 'percent' ? base.times(value).div(100) : value;

    if (estimate.gt(cap)) {
      kind = 'amount';
      value = cap;
    }
  }

  if (kind === 'amount' && value.gt(base)) value = base;

  if (existing.length > 0) {
    const [keep, ...extra] = existing;

    if (extra.length > 0) {
      await trx('pos_order_discounts')
        .withSchema(APP)
        .whereIn(
          'id',
          extra.map((e) => e.id),
        )
        .update({ status: 'removed', removed_at: new Date() });
    }

    await trx('pos_order_discounts')
      .withSchema(APP)
      .where({ id: keep.id })
      .update({ kind, value: value.toFixed(4) });

    return;
  }

  await trx('pos_order_discounts')
    .withSchema(APP)
    .insert({
      order_id: orderId,
      line_id: null,
      source: 'vip_auto',
      kind,
      value: value.toFixed(4),
      reason_code: 'vip_auto',
      requested_by: order.opened_by,
    });
}

import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { GiftWant } from '../../promotions/prm-gifts.types';
import { PromotionsService } from '../../promotions/promotions.service';

import { EDITABLE_STATUSES } from './orders.types';
import { PosGiftsService } from './pos-gifts.service';

const APP = 'app';

interface OrderLite {
  id: string;
  status: string;
  payable_total: string | null;
  opened_by: string;
}

interface ExistingRow {
  id: string;
  line_id: string | null;
  reason: string | null;
  value: string;
}

/* what the VIP sync must honour (from the promotion engine) */
export interface PromoVipDecision {
  suppress: boolean;
  applies: boolean;
}

export interface PromoSyncResult {
  vip: PromoVipDecision | null;
}

/*
 * PRM <-> POS bridge. `sync` runs inside the order lock (from
 * recalcDiscounts) and mirrors the pending promotion applications into
 * pos_order_discounts rows with source 'promotion'. It is fail-open: a
 * problem in the promotion engine is logged and the order carries on without
 * promotions (the engine runs in a savepoint, so a SQL error cannot poison the
 * order transaction). `commit` / `reverse` are fail-closed.
 */
@Injectable()
export class PosPromotionsService {
  private readonly logger = new Logger(PosPromotionsService.name);

  constructor(
    private readonly promotions: PromotionsService,
    private readonly gifts: PosGiftsService,
  ) {}

  private key(lineId: string | null, code: string | null, amount: string) {
    return `${lineId ?? ''}|${code ?? ''}|${new Decimal(amount).toFixed(4)}`;
  }

  async sync(trx: Knex.Transaction, orderId: string): Promise<PromoSyncResult> {
    const order = await trx('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderLite[]>('id', 'status', 'payable_total', 'opened_by')
      .first();

    /* frozen (money taken) or closed orders keep what they have */
    if (
      !order ||
      order.payable_total !== null ||
      !EDITABLE_STATUSES.includes(order.status)
    ) {
      return { vip: null };
    }

    /* the cart the promotions judge: the gift lines they added themselves do not count */
    const lines = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .whereNotExists(
        trx('prm_gift_lines')
          .withSchema(APP)
          .whereRaw('prm_gift_lines.line_id = pos_order_lines.id')
          .whereIn('prm_gift_lines.status', ['pending', 'committed'])
          .select(trx.raw('1')),
      )
      .select<{ id: string }[]>('id')
      .first();
    let desired: { line_id: string; amount: string; code: string }[] = [];
    let vip: PromoVipDecision | null = null;
    let wantedGifts: GiftWant[] = [];
    let reconcileGifts = !lines;

    if (lines) {
      try {
        const res = await trx.transaction((sp) =>
          this.promotions.applyToOrder(sp, orderId, {
            userId: order.opened_by,
          }),
        );

        desired = res.discount_rows.map((row) => ({
          line_id: row.line_id,
          amount: row.amount,
          code: row.promotion_code,
        }));
        vip = res.vip
          ? { suppress: res.vip.suppress, applies: res.vip.applies }
          : null;
        /* FR-PRM-010: free gifts become real order lines */
        wantedGifts = res.gift_wants;
        reconcileGifts = true;
      } catch (error) {
        this.logger.warn(
          `Promotions skipped for order ${orderId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );

        return { vip: null };
      }
    }

    if (reconcileGifts) {
      try {
        await trx.transaction((sp) =>
          this.gifts.reconcile(sp, orderId, order.opened_by, wantedGifts),
        );
      } catch (error) {
        this.logger.warn(
          `Free-gift lines skipped for order ${orderId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const existing = await trx('pos_order_discounts')
      .withSchema(APP)
      .where({ order_id: orderId, source: 'promotion', status: 'active' })
      .select<ExistingRow[]>('id', 'line_id', 'reason', 'value');
    const have = existing.map((e) => this.key(e.line_id, e.reason, e.value));
    const want = desired.map((d) => this.key(d.line_id, d.code, d.amount));
    const same =
      have.length === want.length &&
      [...have].sort().join(',') === [...want].sort().join(',');

    if (!same) {
      if (existing.length > 0) {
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
      }

      if (desired.length > 0) {
        await trx('pos_order_discounts')
          .withSchema(APP)
          .insert(
            desired.map((d) => ({
              order_id: orderId,
              line_id: d.line_id,
              source: 'promotion',
              kind: 'amount',
              value: new Decimal(d.amount).toFixed(4),
              reason_code: 'promotion',
              reason: d.code,
              requested_by: order.opened_by,
            })),
          );
      }
    }

    return { vip };
  }

  /* is a non-stackable promotion on the order? (points cannot be combined with it) */
  async hasNonStackable(trx: Knex, orderId: string): Promise<boolean> {
    const row = await trx('prm_applications as a')
      .withSchema(APP)
      .join('prm_promotions as p', 'p.id', 'a.promotion_id')
      .where('a.order_id', orderId)
      .whereIn('a.status', ['pending', 'committed'])
      .whereNot('p.exclusivity', 'stackable')
      .select<{ id: string }[]>('a.id')
      .first();

    return Boolean(row);
  }

  /* before a manual / comp discount: throws PRM_MANUAL_DISCOUNT_BLOCKED / PRM_DISCOUNT_CAP_EXCEEDED */
  async assertManual(
    trx: Knex.Transaction,
    orderId: string,
    amount: string,
  ): Promise<{ requires_approval: boolean }> {
    const res = await this.promotions.assertManualDiscountAllowed(
      trx,
      orderId,
      amount,
    );

    return { requires_approval: res.requires_approval };
  }

  /* final posting when the bill is frozen / the invoice issued */
  async commit(
    trx: Knex.Transaction,
    orderId: string,
    userId: string,
    /* the invoice step: the free gifts are booked as promotion expense (needs the stock issued by now) */
    finalizeGifts = false,
  ): Promise<void> {
    await this.promotions.commitOrder(trx, orderId, { userId });

    if (finalizeGifts) await this.gifts.postFinal(trx, orderId, userId);
  }

  /* cancel / void / full refund / payment void */
  async reverse(
    trx: Knex.Transaction,
    orderId: string,
    reason: string,
    userId: string,
  ): Promise<void> {
    await this.promotions.reverse(trx, orderId, reason, userId);
    await this.gifts.reverse(trx, orderId, userId);
  }
}

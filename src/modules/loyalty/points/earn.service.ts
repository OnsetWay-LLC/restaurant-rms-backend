import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { promoPointsOfOrder } from '../../promotions/prm-points-grants';
import { cancelTarget, earnPointsForLines } from '../common/loyalty-math';
import type { EarnLine } from '../common/loyalty-math';
import { writeEvent } from '../common/loyalty-util';
import { PointsEngineService } from '../ledger/points-engine.service';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { TxRow } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

import { BonusService } from './bonus.service';
import { TierService } from './tier.service';

export interface EarnInput {
  invoiceId: string;
  /* defaults to the customer of the invoice */
  customerId?: string | null;
  userId: string;
  deviceId?: string | null;
  /* value paid with points on this bill; read from pos_payments when omitted */
  pointsPaidValue?: string | null;
  /* order lines that must not earn (gift-card purchases ...) */
  excludedLineIds?: string[];
}

export type EarnSkipReason =
  | 'no_customer'
  | 'not_enrolled'
  | 'customer_inactive'
  | 'branch_disabled'
  | 'staff'
  | 'no_points';

export interface EarnResult {
  earned: number;
  skipped: EarnSkipReason | null;
  tx_id: string | null;
  lot_id: string | null;
  balance_after: number | null;
  expires_at: Date | null;
  tier_multiplier: string | null;
  bonus_points: number;
  /* FR-PRM-011: multiplier / bonus of the promotions of the order (read from PRM) */
  promo_multiplier?: string | null;
  promo_bonus_points?: number;
  /* points that paid back a negative balance instead of becoming usable */
  recovered_debt: number;
  duplicate: boolean;
}

export interface InvoiceLite {
  id: string;
  order_id: string;
  branch_id: string;
  customer_id: string | null;
  grand_total: string;
  business_date: string;
  status: string;
  snapshot: { lines?: SnapshotLine[] } | null;
}

export interface SnapshotLine {
  id: string;
  item_id: string;
  status?: string;
  tax: { net_amount: string } | null;
}

const NOTHING: EarnResult = {
  earned: 0,
  skipped: null,
  tx_id: null,
  lot_id: null,
  balance_after: null,
  expires_at: null,
  tier_multiplier: null,
  bonus_points: 0,
  recovered_debt: 0,
  duplicate: false,
};

/*
 * LOY — earning and cancelling points for POS invoices. Called from the
 * POS in the SAME transaction that issues the invoice, so the invoice,
 * the points, the lot and the accounting entry commit or roll back
 * together.
 */
@Injectable()
export class EarnService {
  constructor(
    private readonly ledger: PointsLedgerService,
    private readonly engine: PointsEngineService,
    private readonly settings: LoyaltySettingsService,
    private readonly tiers: TierService,
    private readonly bonus: BonusService,
  ) {}

  private async categoryRates(
    trx: Knex.Transaction,
    itemIds: string[],
  ): Promise<Map<string, Decimal>> {
    const result = new Map<string, Decimal>();

    if (itemIds.length === 0) return result;

    const overrides = await trx('loy_category_rates')
      .withSchema(APP)
      .where({ is_active: true })
      .select<{ category_id: string; earn_rate: string }[]>(
        'category_id',
        'earn_rate',
      );

    if (overrides.length === 0) return result;

    const rateOf = new Map(
      overrides.map((row) => [row.category_id, new Decimal(row.earn_rate)]),
    );
    const categories = await trx('mnu_categories')
      .withSchema(APP)
      .select<{ id: string; parent_category_id: string | null }[]>(
        'id',
        'parent_category_id',
      );
    const parentOf = new Map(
      categories.map((row) => [row.id, row.parent_category_id]),
    );
    const items = await trx('mnu_items')
      .withSchema(APP)
      .whereIn('id', itemIds)
      .select<{ id: string; category_id: string | null }[]>(
        'id',
        'category_id',
      );

    for (const item of items) {
      let category = item.category_id;
      let hops = 0;

      /* the nearest category with an override wins; walk up the parents */
      while (category && hops < 10) {
        const rate = rateOf.get(category);

        if (rate) {
          result.set(item.id, rate);
          break;
        }

        category = parentOf.get(category) ?? null;
        hops += 1;
      }
    }

    return result;
  }

  private async isStaff(
    trx: Knex.Transaction,
    phone: string,
  ): Promise<boolean> {
    const result = await trx.raw<{ rows: { id: string }[] }>(
      `SELECT u.id FROM ${APP}.sec_users u
        WHERE u.status = 'active' AND u.phone IS NOT NULL
          AND right(regexp_replace(u.phone, '\\D', '', 'g'), 9)
            = right(regexp_replace(?, '\\D', '', 'g'), 9)
        LIMIT 1`,
      [phone],
    );

    return result.rows.length > 0;
  }

  async earnForInvoice(
    trx: Knex.Transaction,
    input: EarnInput,
  ): Promise<EarnResult> {
    const key = `earn:${input.invoiceId}`;
    const again = await this.ledger.findByKey(trx, key);

    if (again) {
      const lot = await trx('loy_point_lots')
        .withSchema(APP)
        .where({ earn_tx_id: again.id })
        .select<{ id: string }[]>('id')
        .first();

      return {
        ...NOTHING,
        earned: again.points,
        tx_id: again.id,
        lot_id: lot?.id ?? null,
        balance_after: again.balance_after,
        duplicate: true,
      };
    }

    const invoice = await trx('pos_invoices')
      .withSchema(APP)
      .where({ id: input.invoiceId })
      .select<InvoiceLite[]>(
        'id',
        'order_id',
        'branch_id',
        'customer_id',
        'grand_total',
        'business_date',
        'status',
        'snapshot',
      )
      .first();

    if (!invoice) return { ...NOTHING, skipped: 'no_customer' };

    const customerId = input.customerId ?? invoice.customer_id;

    if (!customerId) return { ...NOTHING, skipped: 'no_customer' };

    const customer = await this.ledger.lockCustomer(trx, customerId);

    if (customer.anonymized_at || customer.merged_into) {
      return { ...NOTHING, skipped: 'customer_inactive' };
    }

    if (!customer.loyalty_enrolled) {
      return { ...NOTHING, skipped: 'not_enrolled' };
    }

    if (!(await this.settings.isBranchEnabled(trx, invoice.branch_id))) {
      return { ...NOTHING, skipped: 'branch_disabled' };
    }

    const settings = await this.settings.current(trx);

    if (
      !settings.staff_participation &&
      (await this.isStaff(trx, customer.phone))
    ) {
      return { ...NOTHING, skipped: 'staff' };
    }

    const snapshotLines = (invoice.snapshot?.lines ?? []).filter(
      (line) => (line.status ?? 'active') === 'active' && line.tax,
    );
    const comp = await trx('pos_order_discount_lines as dl')
      .withSchema(APP)
      .join('pos_order_discounts as d', 'd.id', 'dl.discount_id')
      .whereIn(
        'dl.line_id',
        snapshotLines.map((line) => line.id),
      )
      .andWhere('d.status', 'active')
      .andWhere('d.source', 'comp')
      .select<{ line_id: string }[]>('dl.line_id');
    const skipLines = new Set([
      ...comp.map((row) => row.line_id),
      ...(input.excludedLineIds ?? []),
    ]);
    const eligible = snapshotLines.filter((line) => !skipLines.has(line.id));
    const overrides = await this.categoryRates(
      trx,
      eligible.map((line) => line.item_id),
    );
    const base = new Decimal(settings.earn_rate);
    const lines: EarnLine[] = eligible.map((line) => ({
      net: new Decimal(line.tax?.net_amount ?? 0),
      rate: overrides.get(line.item_id) ?? base,
    }));
    let pointsPaid = new Decimal(input.pointsPaidValue ?? 0);

    if (input.pointsPaidValue === undefined || input.pointsPaidValue === null) {
      const paid = await trx('pos_payments')
        .withSchema(APP)
        .where({
          order_id: invoice.order_id,
          method: 'loyalty_points',
          status: 'completed',
        })
        .sum<{ total: string | null }[]>('amount as total')
        .first();

      pointsPaid = new Decimal(paid?.total ?? 0);
    }

    const grand = new Decimal(invoice.grand_total);
    const share = grand.gt(0)
      ? Decimal.min(1, pointsPaid.div(grand))
      : new Decimal(0);
    const tier = await this.tiers.getEffectiveTier(trx, customerId);
    const multiplier = new Decimal(tier?.earn_multiplier ?? 1);
    /* FR-PRM-011: a promotion "x2 points" multiplies on top of the tier multiplier; its bonus points are added when the bill earned something */
    const promo = await promoPointsOfOrder(trx, invoice.order_id);
    const basePoints = earnPointsForLines(
      lines,
      share,
      multiplier.mul(promo.multiplier),
    );
    const points = basePoints > 0 ? basePoints + promo.bonus_points : 0;
    const priorEarns = await trx('loy_point_transactions')
      .withSchema(APP)
      .where({ customer_id: customerId, tx_type: 'earn' })
      .count<{ count: string }[]>('id as count')
      .first();

    await this.sameDayAlert(
      trx,
      customerId,
      invoice,
      settings.same_day_alert_threshold,
    );

    let result: EarnResult = {
      ...NOTHING,
      skipped: 'no_points',
      tier_multiplier: multiplier.toFixed(3),
    };

    if (points > 0) {
      const credited = await this.engine.credit(trx, {
        customer_id: customerId,
        branch_id: invoice.branch_id,
        points,
        kind: 'earn',
        idempotency_key: key,
        user_id: input.userId,
        device_id: input.deviceId,
        order_id: invoice.order_id,
        invoice_id: invoice.id,
        settings,
        reason: 'Points for a paid invoice',
        meta: {
          earn_rate: settings.earn_rate,
          tier: tier?.tier_code ?? null,
          multiplier: multiplier.toFixed(3),
          promo_multiplier: promo.multiplier.toFixed(3),
          promo_bonus_points: promo.bonus_points,
          promo_codes: promo.promotion_codes,
          paid_with_points_share: share.toFixed(4),
        },
        recover_debt: true,
      });

      result = {
        ...NOTHING,
        recovered_debt: credited.recovered,
        earned: points,
        tx_id: credited.tx.id,
        lot_id: credited.lot.id,
        balance_after: credited.tx.balance_after,
        expires_at: credited.lot.expires_at,
        tier_multiplier: multiplier.toFixed(3),
        promo_multiplier: promo.multiplier.toFixed(3),
        promo_bonus_points: promo.bonus_points,
      };
    }

    if (Number(priorEarns?.count ?? 0) === 0) {
      const first = await this.bonus.grant(trx, {
        customer_id: customerId,
        branch_id: invoice.branch_id,
        bonus_type: 'first_visit',
        period_key: 'once',
        user_id: input.userId,
      });

      if (first) {
        result = {
          ...result,
          bonus_points: first.points,
          balance_after: first.balance_after,
        };
      }
    }

    return result;
  }

  private async sameDayAlert(
    trx: Knex.Transaction,
    customerId: string,
    invoice: InvoiceLite,
    threshold: number,
  ): Promise<void> {
    const count = await trx('pos_invoices')
      .withSchema(APP)
      .where({ customer_id: customerId, business_date: invoice.business_date })
      .count<{ count: string }[]>('id as count')
      .first();

    if (Number(count?.count ?? 0) >= threshold) {
      await writeEvent(trx, {
        type: 'same_day_invoices',
        severity: 'warning',
        customerId,
        branchId: invoice.branch_id,
        payload: {
          invoice_id: invoice.id,
          business_date: invoice.business_date,
          invoices_today: Number(count?.count ?? 0),
          threshold,
        },
      });
    }
  }

  /*
   * A refund (full or partial) takes the points back in proportion to the
   * share of the invoice refunded. `cumulative_ratio` = everything refunded
   * on the invoice so far / invoice total. The balance may go negative; the
   * next earn pays it back and no redemption is allowed meanwhile.
   */
  async reverseForRefund(
    trx: Knex.Transaction,
    input: {
      invoiceId: string;
      refundId: string;
      /* everything refunded on the invoice so far / the invoice total */
      cumulativeRatio: string;
      userId: string;
      deviceId?: string | null;
    },
  ): Promise<{ cancelled: number; shortfall: number; tx_id: string | null }> {
    const key = `cancel:${input.refundId}`;
    const again = await this.ledger.findByKey(trx, key);

    if (again)
      return { cancelled: -again.points, shortfall: 0, tx_id: again.id };

    const earn = await trx('loy_point_transactions')
      .withSchema(APP)
      .where({ invoice_id: input.invoiceId, tx_type: 'earn' })
      .select<TxRow[]>('*')
      .first();

    if (!earn) return { cancelled: 0, shortfall: 0, tx_id: null };

    await this.ledger.lockCustomer(trx, earn.customer_id);

    const earnLot = await trx('loy_point_lots')
      .withSchema(APP)
      .where({ earn_tx_id: earn.id })
      .select<{ id: string }[]>('id')
      .first();
    const done = await trx('loy_point_transactions')
      .withSchema(APP)
      .where({ invoice_id: input.invoiceId, tx_type: 'cancel' })
      .sum<{ total: string | null }[]>('points as total')
      .first();
    const alreadyCancelled = -Number(done?.total ?? 0);
    const points = cancelTarget(
      earn.points,
      new Decimal(input.cumulativeRatio),
      alreadyCancelled,
    );

    if (points <= 0) return { cancelled: 0, shortfall: 0, tx_id: null };

    const settings = await this.settings.current(trx);
    const result = await this.engine.cancel(trx, {
      customer_id: earn.customer_id,
      branch_id: earn.branch_id,
      points,
      kind: 'cancel',
      idempotency_key: key,
      user_id: input.userId,
      device_id: input.deviceId,
      settings,
      invoice_id: input.invoiceId,
      refund_id: input.refundId,
      order_id: earn.order_id,
      reason: 'Refund of the invoice',
      prefer_lot_id: earnLot?.id ?? null,
      allow_negative: true,
    });

    return {
      cancelled: points,
      shortfall: result.shortfall,
      tx_id: result.tx.id,
    };
  }
}

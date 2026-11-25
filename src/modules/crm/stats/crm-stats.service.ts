import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';

const APP = 'app';

const CHANNEL_OF: Record<string, string> = {
  dine_in: 'dine_in',
  qr_order: 'dine_in',
  takeaway: 'takeaway',
  drive_thru: 'takeaway',
  kiosk: 'takeaway',
  delivery: 'delivery',
};

export interface PaidOrderLite {
  id: string;
  branch_id: string;
  customer_id: string | null;
  order_type: string;
  guests: number | null;
  created_at: Date;
}

interface TierRow {
  id: string;
  tier_code: string;
  priority: number;
  min_spend_threshold: string;
  min_visit_count: number;
  evaluation_window_days: number;
  demotion_grace_days: number;
}

/*
 * Decisions C14 / B2 — customer statistics and the automatic VIP tier.
 * Statistics change when an order is PAID (not confirmed); a refund lowers
 * the spend through an audit entry, never silently. The tier is promoted at
 * once when a payment pushes the customer over a threshold (spend AND
 * visits, a zero threshold is ignored); demotion waits for the daily job
 * and the tier's grace period. A tier set by hand is never touched by the
 * automatic rules.
 */
@Injectable()
export class CrmStatsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* called inside the transaction that issues the invoice */
  async afterPaid(
    trx: Knex.Transaction,
    order: PaidOrderLite,
    grandTotal: Decimal,
  ): Promise<void> {
    if (!order.customer_id) return;

    const customer = await trx('crm_customers')
      .withSchema(APP)
      .where({ id: order.customer_id })
      .forUpdate()
      .select<{ id: string; anonymized_at: Date | null }[]>(
        'id',
        'anonymized_at',
      )
      .first();

    if (!customer || customer.anonymized_at) return;

    /* the customer row is locked, so this check cannot race */
    const counted = await trx('crm_customer_visits')
      .withSchema(APP)
      .where({ order_id: order.id })
      .select<{ id: string }[]>('id')
      .first();

    /* a paid order is counted once */
    if (counted) return;

    await trx('crm_customer_visits')
      .withSchema(APP)
      .insert({
        customer_id: customer.id,
        branch_id: order.branch_id,
        order_id: order.id,
        channel: CHANNEL_OF[order.order_type] ?? 'takeaway',
        party_size: order.guests && order.guests > 0 ? order.guests : null,
        checked_in_at: order.created_at,
        checked_out_at: trx.fn.now(),
      });

    await trx.raw(
      `UPDATE ${APP}.crm_customers
          SET lifetime_orders = lifetime_orders + 1,
              lifetime_spend = lifetime_spend + ?,
              first_order_at = COALESCE(first_order_at, now()),
              last_order_at = now(),
              segment_code = CASE WHEN segment_code IN ('at_risk','churned','new')
                                  THEN 'active' ELSE segment_code END,
              updated_at = now()
        WHERE id = ?`,
      [grandTotal.toFixed(4), customer.id],
    );

    await this.evaluateVip(trx, customer.id, false);
  }

  /* a refund lowers the lifetime spend and leaves a trail (C14) */
  async afterRefund(
    trx: Knex.Transaction,
    customerId: string | null,
    amount: Decimal,
    refundId: string,
    userId: string,
  ): Promise<void> {
    if (!customerId) return;

    const row = await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .forUpdate()
      .select<{ lifetime_spend: string }[]>('lifetime_spend')
      .first();

    if (!row) return;

    const before = new Decimal(row.lifetime_spend);
    const after = Decimal.max(0, before.minus(amount));

    await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .update({ lifetime_spend: after.toFixed(4), updated_at: trx.fn.now() });

    await this.audit.record(
      {
        customerId,
        entityType: 'crm_customer',
        entityId: customerId,
        eventType: 'stats_refund_adjustment',
        before: { lifetime_spend: before.toFixed(4) },
        after: { lifetime_spend: after.toFixed(4), refund_id: refundId },
        actorUserId: userId,
      },
      trx,
    );
  }

  /* ---------------------------- VIP rules -------------------------- */

  private async tiers(db: Knex | Knex.Transaction): Promise<TierRow[]> {
    return db('crm_vip_tiers')
      .withSchema(APP)
      .where({ is_active: true })
      .select<TierRow[]>(
        'id',
        'tier_code',
        'priority',
        'min_spend_threshold',
        'min_visit_count',
        'evaluation_window_days',
        'demotion_grace_days',
      )
      .orderBy('priority', 'desc');
  }

  private async windowStats(
    db: Knex | Knex.Transaction,
    customerId: string,
    days: number,
  ): Promise<{ spend: Decimal; visits: number }> {
    const result = await db.raw<{ rows: { spend: string; visits: string }[] }>(
      `SELECT COALESCE((
                SELECT sum(i.grand_total)
                  FROM ${APP}.pos_invoices i
                  JOIN ${APP}.pos_orders o ON o.id = i.order_id
                 WHERE o.customer_id = ? AND i.issued_at >= now() - make_interval(days => ?)
              ), 0)
            - COALESCE((
                SELECT sum(r.amount)
                  FROM ${APP}.pos_refunds r
                  JOIN ${APP}.pos_orders o ON o.id = r.order_id
                 WHERE o.customer_id = ? AND r.status = 'completed'
                   AND r.created_at >= now() - make_interval(days => ?)
              ), 0) AS spend,
              (SELECT count(*) FROM ${APP}.crm_customer_visits v
                WHERE v.customer_id = ? AND NOT v.is_voided
                  AND v.checked_in_at >= now() - make_interval(days => ?)) AS visits`,
      [customerId, days, customerId, days, customerId, days],
    );
    const row = result.rows[0];

    return {
      spend: Decimal.max(0, new Decimal(row.spend)),
      visits: Number(row.visits),
    };
  }

  /*
   * The best tier the customer qualifies for: spend AND visits within the
   * tier's own window; a threshold of zero is ignored.
   */
  async qualifyingTier(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<TierRow | null> {
    const tiers = await this.tiers(db);
    const cache = new Map<number, { spend: Decimal; visits: number }>();

    for (const tier of tiers) {
      let stats = cache.get(tier.evaluation_window_days);

      if (!stats) {
        stats = await this.windowStats(
          db,
          customerId,
          tier.evaluation_window_days,
        );
        cache.set(tier.evaluation_window_days, stats);
      }

      const spendOk =
        new Decimal(tier.min_spend_threshold).isZero() ||
        stats.spend.gte(tier.min_spend_threshold);
      const visitsOk =
        tier.min_visit_count === 0 || stats.visits >= tier.min_visit_count;
      const hasAnyThreshold =
        !new Decimal(tier.min_spend_threshold).isZero() ||
        tier.min_visit_count > 0;

      if (hasAnyThreshold && spendOk && visitsOk) return tier;
    }

    return null;
  }

  async evaluateVip(
    trx: Knex.Transaction,
    customerId: string,
    allowDemotion: boolean,
  ): Promise<void> {
    const last = await trx('crm_vip_tier_history')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .orderBy('changed_at', 'desc')
      .select<{ trigger_type: string }[]>('trigger_type')
      .first();

    /* a tier chosen by a person stays until a person changes it */
    if (last?.trigger_type === 'manual') return;

    const current = await trx('crm_customer_vip_status as vs')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 'vs.tier_id')
      .where('vs.customer_id', customerId)
      .select<
        {
          tier_id: string;
          priority: number;
          at_risk_since: Date | null;
          demotion_grace_days: number;
        }[]
      >('vs.tier_id', 't.priority', 'vs.at_risk_since', 't.demotion_grace_days')
      .first();
    const target = await this.qualifyingTier(trx, customerId);

    const move = async (toTierId: string | null, reason: string) => {
      if (toTierId) {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .insert({
            customer_id: customerId,
            tier_id: toTierId,
            effective_from: trx.fn.now(),
            at_risk_since: null,
          })
          .onConflict('customer_id')
          .merge({
            tier_id: toTierId,
            effective_from: trx.fn.now(),
            at_risk_since: null,
          });
      } else {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .delete();
      }

      await trx('crm_vip_tier_history')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          from_tier_id: current?.tier_id ?? null,
          to_tier_id: toTierId,
          trigger_type: 'auto',
          reason,
        });
      await this.audit.record(
        {
          customerId,
          entityType: 'crm_customer_vip_status',
          entityId: customerId,
          eventType: 'vip_tier_changed',
          before: { tier_id: current?.tier_id ?? null },
          after: { tier_id: toTierId, trigger_type: 'auto', reason },
          actorUserId: null,
        },
        trx,
      );
    };

    /* promotion is immediate */
    if (target && (!current || target.priority > current.priority)) {
      await move(target.id, 'Reached the tier thresholds');
      return;
    }

    if (!current) return;

    const stillQualifies = target && target.priority >= current.priority;

    if (stillQualifies) {
      if (current.at_risk_since) {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .update({ at_risk_since: null });
      }
      return;
    }

    if (!allowDemotion) return;

    if (!current.at_risk_since) {
      await trx('crm_customer_vip_status')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .update({ at_risk_since: trx.fn.now() });
      return;
    }

    const graceEnds =
      new Date(current.at_risk_since).getTime() +
      current.demotion_grace_days * 86400000;

    if (Date.now() >= graceEnds) {
      await move(
        target?.id ?? null,
        'Below the tier thresholds after the grace period',
      );
    }
  }

  /* daily job: demotions for everyone who holds a tier */
  async evaluateAllVip(): Promise<number> {
    const rows = await this.db()('crm_customer_vip_status')
      .withSchema(APP)
      .select<{ customer_id: string }[]>('customer_id');

    for (const row of rows) {
      await this.db().transaction((trx) =>
        this.evaluateVip(trx, row.customer_id, true),
      );
    }

    return rows.length;
  }

  /* ------------------------------ health --------------------------- */

  /*
   * FR-CRM-007 + decision B7 — segment (health status) and churn risk.
   * churn_risk_score = 50% recency + 30% drop in order frequency + 20% drop
   * in spend (last 90 days against the customer's own history); fixed
   * weights, not editable from the UI.
   */
  async refreshHealth(customerId?: string): Promise<number> {
    const settings = await this.db()('crm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<
        {
          health_active_days: number;
          health_regular_days: number;
          health_at_risk_days: number;
        }[]
      >('health_active_days', 'health_regular_days', 'health_at_risk_days')
      .first();
    const s = settings ?? {
      health_active_days: 30,
      health_regular_days: 60,
      health_at_risk_days: 90,
    };

    const result: { rowCount?: number } = await this.db().raw(
      `
      WITH m AS (
        SELECT c.id,
               CASE WHEN c.last_order_at IS NULL THEN NULL
                    ELSE floor(extract(epoch FROM (now() - c.last_order_at)) / 86400)::int END AS days_since,
               COALESCE((SELECT count(*) FROM ${APP}.crm_customer_visits v
                          WHERE v.customer_id = c.id AND NOT v.is_voided
                            AND v.checked_in_at >= now() - interval '90 days'), 0) AS orders90,
               COALESCE((SELECT sum(i.grand_total) FROM ${APP}.pos_invoices i
                           JOIN ${APP}.pos_orders o ON o.id = i.order_id
                          WHERE o.customer_id = c.id
                            AND i.issued_at >= now() - interval '90 days'), 0) AS spend90,
               GREATEST(1, floor(extract(epoch FROM (now() - COALESCE(c.first_order_at, now()))) / 86400))::int AS history_days,
               c.lifetime_orders, c.lifetime_spend
          FROM ${APP}.crm_customers c
         WHERE c.anonymized_at IS NULL AND c.merged_into IS NULL
           AND (?::uuid IS NULL OR c.id = ?::uuid)
      ),
      calc AS (
        SELECT m.*,
               CASE WHEN days_since IS NULL THEN 'new'
                    WHEN days_since <= ? THEN 'active'
                    WHEN days_since <= ? THEN 'regular'
                    WHEN days_since <= ? THEN 'at_risk'
                    ELSE 'churned' END AS seg,
               LEAST(100, GREATEST(0, COALESCE(days_since, 0)::numeric / ? * 100)) AS recency,
               CASE WHEN lifetime_orders = 0 OR history_days < 90 THEN 0
                    ELSE LEAST(100, GREATEST(0,
                      (1 - orders90 / NULLIF(lifetime_orders::numeric / history_days * 90, 0)) * 100)) END AS freq_drop,
               CASE WHEN lifetime_spend = 0 OR history_days < 90 THEN 0
                    ELSE LEAST(100, GREATEST(0,
                      (1 - spend90 / NULLIF(lifetime_spend / history_days * 90, 0)) * 100)) END AS spend_drop
          FROM m
      )
      UPDATE ${APP}.crm_customers c
         SET segment_code = calc.seg,
             health_orders_90d = calc.orders90,
             health_spend_90d = calc.spend90,
             churn_risk_score = CASE WHEN calc.days_since IS NULL THEN NULL
               ELSE round(calc.recency * 0.5 + calc.freq_drop * 0.3 + calc.spend_drop * 0.2)::smallint END,
             health_calculated_at = now()
        FROM calc
       WHERE c.id = calc.id
      `,
      [
        customerId ?? null,
        customerId ?? null,
        s.health_active_days,
        s.health_regular_days,
        s.health_at_risk_days,
        s.health_at_risk_days,
      ],
    );

    return result.rowCount ?? 0;
  }
}

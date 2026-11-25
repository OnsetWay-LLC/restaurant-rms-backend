import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { EffectiveTier } from '../loyalty.types';

export interface TierRow {
  id: string;
  tier_code: string;
  name: string;
  priority: number;
  earn_multiplier: string;
  min_spend_threshold: string;
  min_visit_count: number;
  evaluation_window_days: number;
}

/*
 * LOY — tiers are the CRM VIP tiers (one ladder). The effective tier of a
 * customer is the higher of the tier CRM computed and a valid manual grant
 * (OWNER only, with an expiry).
 */
@Injectable()
export class TierService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async getEffectiveTier(
    db: Knex | Knex.Transaction | null,
    customerId: string,
  ): Promise<EffectiveTier | null> {
    const q = db ?? this.db();
    const auto = await q('crm_customer_vip_status as vs')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 'vs.tier_id')
      .where('vs.customer_id', customerId)
      .select<TierRow[]>(
        't.id',
        't.tier_code',
        't.name',
        't.priority',
        't.earn_multiplier',
        't.min_spend_threshold',
        't.min_visit_count',
        't.evaluation_window_days',
      )
      .first();
    const grant = await q('loy_tier_grants as g')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 'g.tier_id')
      .where('g.customer_id', customerId)
      .whereNull('g.revoked_at')
      .andWhere((builder) => {
        void builder
          .whereNull('g.valid_until')
          .orWhere('g.valid_until', '>', q.fn.now());
      })
      .orderBy('t.priority', 'desc')
      .select<(TierRow & { valid_until: Date | null })[]>(
        't.id',
        't.tier_code',
        't.name',
        't.priority',
        't.earn_multiplier',
        't.min_spend_threshold',
        't.min_visit_count',
        't.evaluation_window_days',
        'g.valid_until',
      )
      .first();

    if (grant && (!auto || grant.priority > auto.priority)) {
      return {
        tier_id: grant.id,
        tier_code: grant.tier_code,
        name: grant.name,
        priority: grant.priority,
        earn_multiplier: grant.earn_multiplier,
        source: 'grant',
        valid_until: grant.valid_until,
      };
    }

    if (!auto) return null;

    return {
      tier_id: auto.id,
      tier_code: auto.tier_code,
      name: auto.name,
      priority: auto.priority,
      earn_multiplier: auto.earn_multiplier,
      source: 'auto',
      valid_until: null,
    };
  }

  /* spend and visits of the customer in the last `days` (same rule as CRM B2) */
  async windowStats(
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

  /* how far the customer is from the next tier of the ladder */
  async progress(customerId: string) {
    const current = await this.getEffectiveTier(null, customerId);
    const tiers = await this.db()('crm_vip_tiers')
      .withSchema(APP)
      .where({ is_active: true })
      .orderBy('priority', 'asc')
      .select<TierRow[]>(
        'id',
        'tier_code',
        'name',
        'priority',
        'earn_multiplier',
        'min_spend_threshold',
        'min_visit_count',
        'evaluation_window_days',
      );
    const next = tiers.find(
      (tier) => !current || tier.priority > current.priority,
    );

    if (!next) {
      return { current, next: null, is_top_tier: true };
    }

    const stats = await this.windowStats(
      this.db(),
      customerId,
      next.evaluation_window_days,
    );
    const spendNeeded = Decimal.max(
      0,
      new Decimal(next.min_spend_threshold).minus(stats.spend),
    );
    const visitsNeeded = Math.max(0, next.min_visit_count - stats.visits);
    const spendPct = new Decimal(next.min_spend_threshold).isZero()
      ? new Decimal(100)
      : Decimal.min(100, stats.spend.div(next.min_spend_threshold).mul(100));
    const visitsPct =
      next.min_visit_count === 0
        ? new Decimal(100)
        : Decimal.min(
            100,
            new Decimal(stats.visits).div(next.min_visit_count).mul(100),
          );

    return {
      current,
      next: {
        tier_id: next.id,
        tier_code: next.tier_code,
        name: next.name,
        earn_multiplier: next.earn_multiplier,
        window_days: next.evaluation_window_days,
        spend: {
          current: stats.spend.toFixed(3),
          required: new Decimal(next.min_spend_threshold).toFixed(3),
          remaining: spendNeeded.toFixed(3),
          percent: spendPct.toFixed(1),
        },
        visits: {
          current: stats.visits,
          required: next.min_visit_count,
          remaining: visitsNeeded,
          percent: visitsPct.toFixed(1),
        },
      },
      is_top_tier: false,
    };
  }
}

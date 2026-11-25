import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { many, S } from '../delivery.db';

import type { ReportQueryDto } from './dto/ops.dto';
import { applyScope, d, m4 } from './ops.common';

const avg = (values: number[]): number | null =>
  values.length === 0
    ? null
    : Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10;

@Injectable()
export class DlvReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* FR-DLV-006: on-time rate, delay and the three stages of the trip */
  async sla(query: ReportQueryDto, scope: DataScope) {
    const base = this.db.from(`${S}.dlv_orders as o`);

    applyScope(base, scope, 'o.branch_id');

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void base.where('o.branch_id', query.branch_id);
    }

    const rows = await many<{
      sla_status: string | null;
      delay_minutes: number | null;
      confirmed_at: Date | null;
      ready_at: Date | null;
      out_for_delivery_at: Date | null;
      delivered_at: Date;
    }>(
      base
        .where('o.status', 'delivered')
        .where('o.delivered_at', '>=', query.from)
        .where('o.delivered_at', '<', `${query.to}T23:59:59.999Z`)
        .select(
          'o.sla_status',
          'o.delay_minutes',
          'o.confirmed_at',
          'o.ready_at',
          'o.out_for_delivery_at',
          'o.delivered_at',
        ),
    );
    const onTime = rows.filter((r) => r.sla_status === 'on_time').length;
    const mins = (a: Date | null, b: Date | null): number | null =>
      a && b ? Math.max(0, (b.getTime() - a.getTime()) / 60000) : null;
    const clean = (xs: (number | null)[]): number[] =>
      xs.filter((x): x is number => x !== null);

    return {
      from: query.from,
      to: query.to,
      delivered: rows.length,
      on_time: onTime,
      late: rows.length - onTime,
      on_time_percent:
        rows.length === 0
          ? null
          : Math.round((onTime / rows.length) * 1000) / 10,
      avg_delay_minutes: avg(
        rows
          .filter((r) => r.sla_status === 'late')
          .map((r) => r.delay_minutes ?? 0),
      ),
      stages_avg_minutes: {
        kitchen: avg(clean(rows.map((r) => mins(r.confirmed_at, r.ready_at)))),
        wait_before_leaving: avg(
          clean(rows.map((r) => mins(r.ready_at, r.out_for_delivery_at))),
        ),
        road: avg(
          clean(rows.map((r) => mins(r.out_for_delivery_at, r.delivered_at))),
        ),
      },
    };
  }

  /* FR-DLV-026 + BR-DLV-23 */
  async platformPerformance(query: ReportQueryDto, scope: DataScope) {
    const base = this.db
      .from(`${S}.dlv_platform_orders as o`)
      .join(`${S}.dlv_providers as p`, 'p.id', 'o.provider_id');

    applyScope(base, scope, 'o.branch_id');
    if (query.provider_id) void base.where('o.provider_id', query.provider_id);
    if (query.branch_id) void base.where('o.branch_id', query.branch_id);

    const orders = await many<{
      id: string;
      provider_id: string;
      provider_name: string;
      status: string;
      ingestion_mode: string;
      items_total: string;
      tax_total: string;
      commission_amount: string;
      commission_tax: string;
      promo_share: string;
      other_fee_share: string;
      expected_net_payout: string;
      placed_at: Date;
      accepted_at: Date | null;
      cogs: string | null;
    }>(
      base.whereBetween('o.business_date', [query.from, query.to]).select(
        'o.id',
        'o.provider_id',
        'p.name as provider_name',
        'o.status',
        'o.ingestion_mode',
        'o.items_total',
        'o.tax_total',
        'o.commission_amount',
        'o.commission_tax',
        'o.promo_share',
        'o.other_fee_share',
        'o.expected_net_payout',
        'o.placed_at',
        'o.accepted_at',
        this.db.raw(
          `(SELECT SUM(ABS(m.total_cost)) FROM ${S}.dlv_platform_order_stock s
                JOIN ${S}.inv_stock_movements m ON m.id = s.movement_id
               WHERE s.order_id = o.id) AS cogs`,
        ),
      ),
    );
    const actual = await many<{
      provider_id: string;
      gross: string | null;
      commission: string | null;
    }>(
      this.db
        .from(`${S}.dlv_statement_lines as l`)
        .join(`${S}.dlv_statements as s`, 's.id', 'l.statement_id')
        .whereNull('s.voided_at')
        .where('l.line_type', 'order')
        .whereBetween('s.period_to', [query.from, query.to])
        .groupBy('s.provider_id')
        .select('s.provider_id')
        .sum({ gross: 'l.gross_amount', commission: 'l.commission_amount' }),
    );
    const providers = [...new Set(orders.map((o) => o.provider_id))];

    return {
      from: query.from,
      to: query.to,
      providers: providers.map((pid) => {
        const rows = orders.filter((o) => o.provider_id === pid);
        const done = rows.filter((o) => o.status === 'delivered');
        const gross = done.reduce((s, o) => s.plus(o.items_total), d(0));
        const commission = done.reduce(
          (s, o) => s.plus(o.commission_amount),
          d(0),
        );
        const cogs = done.reduce((s, o) => s.plus(o.cogs ?? 0), d(0));
        const sales = done.reduce(
          (s, o) => s.plus(o.items_total).minus(o.tax_total),
          d(0),
        );
        const costs = done.reduce(
          (s, o) =>
            s
              .plus(o.commission_amount)
              .plus(o.commission_tax)
              .plus(o.promo_share)
              .plus(o.other_fee_share),
          d(0),
        );
        const act = actual.find((a) => a.provider_id === pid);
        const contractual = gross.isZero()
          ? null
          : commission.div(gross).mul(100);
        const effective =
          act && d(act.gross ?? 0).gt(0)
            ? d(act.commission ?? 0)
                .div(act.gross ?? 1)
                .mul(100)
            : null;
        const gap =
          contractual && effective ? effective.minus(contractual) : null;
        const waits = rows
          .filter((o) => o.accepted_at)
          .map(
            (o) =>
              ((o.accepted_at as Date).getTime() - o.placed_at.getTime()) /
              1000,
          );

        return {
          provider_id: pid,
          provider_name: rows[0].provider_name,
          orders: rows.length,
          delivered: done.length,
          rejected: rows.filter((o) => o.status === 'rejected').length,
          cancelled: rows.filter((o) => o.status === 'cancelled').length,
          expired: rows.filter((o) => o.status === 'expired').length,
          acceptance_rate_percent:
            rows.length === 0
              ? null
              : Math.round(
                  (rows.filter((o) => o.accepted_at).length / rows.length) *
                    1000,
                ) / 10,
          avg_accept_seconds: avg(waits),
          automation_rate_percent:
            rows.length === 0
              ? null
              : Math.round(
                  (rows.filter((o) => o.ingestion_mode === 'webhook').length /
                    rows.length) *
                    1000,
                ) / 10,
          gross_sales: m4(gross),
          net_sales: m4(sales),
          expected_commission: m4(commission),
          contractual_commission_percent: contractual ? m4(contractual) : null,
          effective_commission_percent: effective ? m4(effective) : null,
          commission_gap_points: gap ? m4(gap) : null,
          commission_alert: gap ? gap.abs().gt(1) : false,
          platform_costs: m4(costs),
          cogs: m4(cogs),
          contribution_margin: m4(sales.minus(costs).minus(cogs)),
          contribution_margin_percent: sales.isZero()
            ? null
            : m4(sales.minus(costs).minus(cogs).div(sales).mul(100)),
        };
      }),
    };
  }
}

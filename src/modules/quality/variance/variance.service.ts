import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualitySettingsService } from '../common/quality-settings.service';
import {
  addDays,
  APP,
  assertBranchAllowed,
  dec2,
  dec4,
  loadBranch,
  localDate,
  pageOf,
  rawRows,
  safeTimezone,
  validationError,
} from '../common/quality.util';
import { VarianceQueryDto } from '../dto/quality.dto';

export interface VarianceRow {
  item_id: string;
  item_name: string;
  theoretical_qty: string;
  actual_qty: string;
  variance_qty: string;
  variance_pct: string | null;
  unit_cost: string;
  variance_value: string;
  documented_qty: string;
  unexplained_qty: string;
  unexplained_value: string;
  status: 'ok' | 'needs_review';
}

export interface VarianceResult {
  branch_id: string;
  business_date: string;
  computed: boolean;
  open_orders: number | null;
  needs_review_count: number;
  items: VarianceRow[];
  total: number;
}

export interface CostCategory {
  key: string;
  value: string;
  pct_of_cogs: string;
  drilldown: { route: string; params: Record<string, string> };
}

export interface CostAllocation {
  branch_id: string;
  from: string;
  to: string;
  insufficient_data: boolean;
  message_ar: string | null;
  cogs: string;
  variance_days: number;
  categories: CostCategory[];
  total_non_revenue: string;
  total_pct_of_cogs: string;
}

interface Part {
  theoretical: Decimal;
  actual: Decimal;
  actualValue: Decimal;
  documented: Decimal;
}

const OPEN_STATUSES =
  "('draft','confirmed','in_kitchen','ready','served','parked')";

/*
 * FR-QLT-003 / 004 - daily theoretical vs actual consumption per branch
 * (operating day in the branch timezone, BR-QLT-05) and the cost
 * allocation dashboard ("where does every penny go").
 */
@Injectable()
export class VarianceService {
  private readonly logger = new Logger(VarianceService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly settings: QualitySettingsService,
    private readonly alerts: QualityAlertsService,
  ) {}

  async compute(
    branchId: string,
    date: string,
    userId: string | null,
  ): Promise<VarianceResult> {
    const knex = this.database.getConnection();
    const branch = await loadBranch(knex, branchId);
    const tz = safeTimezone(branch.timezone_code);
    const settings = await this.settings.get();
    const threshold = new Decimal(settings.variance_review_threshold_pct);

    await knex.transaction(async (trx) => {
      const open = await rawRows<{ n: string }>(
        trx,
        `SELECT count(*)::text AS n FROM ${APP}.pos_orders
          WHERE branch_id = ? AND business_date = ? AND status IN ${OPEN_STATUSES}`,
        [branchId, date],
      );
      const theo = await rawRows<{ item_id: string; qty: string }>(
        trx,
        `SELECT g.inventory_item_id AS item_id,
                SUM(l.quantity * g.base_qty / NULLIF(v.yield_qty, 0))::text AS qty
           FROM ${APP}.pos_order_lines l
           JOIN ${APP}.pos_orders o ON o.id = l.order_id
           JOIN LATERAL (
                SELECT r2.current_version_id FROM ${APP}.rcp_recipes r2
                 WHERE r2.menu_item_id = l.item_id AND r2.recipe_type = 'menu'
                   AND r2.status = 'active'
                   AND (r2.branch_id = o.branch_id OR r2.branch_id IS NULL)
                 ORDER BY (r2.branch_id IS NULL) ASC LIMIT 1) rr ON true
           JOIN ${APP}.rcp_recipe_versions v ON v.id = rr.current_version_id
           JOIN ${APP}.rcp_recipe_ingredients g ON g.version_id = v.id AND g.is_optional = false
          WHERE o.branch_id = ? AND o.business_date = ? AND l.status = 'active'
            AND l.sent_at IS NOT NULL
          GROUP BY g.inventory_item_id`,
        [branchId, date],
      );
      const act = await rawRows<{
        item_id: string;
        qty: string;
        value: string;
      }>(
        trx,
        `SELECT m.item_id, SUM(-m.qty_signed)::text AS qty,
                SUM(-m.qty_signed * COALESCE(m.unit_cost, 0))::text AS value
           FROM ${APP}.inv_stock_movements m
          WHERE m.branch_id = ? AND m.movement_type IN ('issue', 'waste')
            AND (m.server_received_at AT TIME ZONE ?)::date = ?::date
          GROUP BY m.item_id`,
        [branchId, tz, date],
      );
      const doc = await rawRows<{ item_id: string; qty: string }>(
        trx,
        `SELECT item_id, SUM(qty)::text AS qty FROM (
           SELECT item_id, qty FROM ${APP}.qlt_waste_logs
            WHERE branch_id = ? AND business_date = ? AND status = 'approved'
           UNION ALL
           SELECT item_id, qty FROM ${APP}.qlt_staff_meals
            WHERE branch_id = ? AND business_date = ? AND status = 'approved') d
          GROUP BY item_id`,
        [branchId, date, branchId, date],
      );
      const parts = new Map<string, Part>();
      const part = (id: string): Part => {
        let p = parts.get(id);

        if (!p) {
          p = {
            theoretical: new Decimal(0),
            actual: new Decimal(0),
            actualValue: new Decimal(0),
            documented: new Decimal(0),
          };
          parts.set(id, p);
        }

        return p;
      };

      for (const r of theo) part(r.item_id).theoretical = new Decimal(r.qty);
      for (const r of act) {
        part(r.item_id).actual = new Decimal(r.qty);
        part(r.item_id).actualValue = new Decimal(r.value);
      }
      for (const r of doc) part(r.item_id).documented = new Decimal(r.qty);

      const ids = [...parts.keys()];
      const costs =
        ids.length > 0
          ? await trx('inv_items')
              .withSchema(APP)
              .whereIn('id', ids)
              .select<{ id: string; moving_avg_cost: string }[]>(
                'id',
                'moving_avg_cost',
              )
          : [];
      const avg = new Map(
        costs.map((c) => [c.id, new Decimal(c.moving_avg_cost)]),
      );

      await trx('qlt_variance_daily')
        .withSchema(APP)
        .where({ branch_id: branchId, business_date: date })
        .del();

      let review = 0;
      const rows: Record<string, unknown>[] = [];

      for (const [itemId, p] of parts) {
        const variance = p.actual.minus(p.theoretical);
        const unit = p.actual.gt(0)
          ? p.actualValue.div(p.actual)
          : (avg.get(itemId) ?? new Decimal(0));
        const pct = p.theoretical.gt(0)
          ? variance.div(p.theoretical).mul(100)
          : null;
        const unexplained = variance.minus(p.documented);
        const needs =
          pct === null ? unexplained.gt(0) : pct.abs().gt(threshold);

        if (needs) review += 1;

        rows.push({
          branch_id: branchId,
          business_date: date,
          item_id: itemId,
          theoretical_qty: dec4(p.theoretical),
          actual_qty: dec4(p.actual),
          variance_qty: dec4(variance),
          variance_pct: pct ? dec2(pct) : null,
          unit_cost: dec4(unit),
          variance_value: dec4(variance.mul(unit)),
          documented_qty: dec4(p.documented),
          unexplained_qty: dec4(unexplained),
          unexplained_value: dec4(unexplained.mul(unit)),
          status: needs ? 'needs_review' : 'ok',
        });
      }

      for (let i = 0; i < rows.length; i += 200) {
        await trx('qlt_variance_daily')
          .withSchema(APP)
          .insert(rows.slice(i, i + 200));
      }

      await trx.raw(
        `INSERT INTO ${APP}.qlt_variance_runs
           (branch_id, business_date, open_orders, rows_count, needs_review_count, computed_by, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, now())
         ON CONFLICT (branch_id, business_date) DO UPDATE SET
           open_orders = EXCLUDED.open_orders, rows_count = EXCLUDED.rows_count,
           needs_review_count = EXCLUDED.needs_review_count,
           computed_by = EXCLUDED.computed_by, computed_at = now()`,
        [branchId, date, Number(open[0]?.n ?? 0), rows.length, review, userId],
      );

      if (review > 0) {
        await this.alerts.raise(trx, {
          eventType: 'variance_review',
          branchId,
          title: `${review} items need variance review on ${date}`,
          entityType: 'qlt_variance',
          dedupeKey: `variance:${branchId}:${date}`,
          actorUserId: userId,
        });
      }
    });

    return this.list({
      branch_id: branchId,
      date,
      limit: 200,
    });
  }

  async list(query: VarianceQueryDto): Promise<VarianceResult> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const knex = this.database.getConnection();
    const run = await rawRows<{
      open_orders: number;
      needs_review_count: number;
    }>(
      knex,
      `SELECT open_orders, needs_review_count FROM ${APP}.qlt_variance_runs
        WHERE branch_id = ? AND business_date = ?`,
      [query.branch_id, query.date],
    );
    const statusCond = query.status ? ' AND v.status = ?' : '';
    const binds: unknown[] = [
      query.branch_id,
      query.date,
      ...(query.status ? [query.status] : []),
    ];
    const items = await rawRows<VarianceRow>(
      knex,
      `SELECT v.item_id, i.name AS item_name, v.theoretical_qty, v.actual_qty, v.variance_qty,
              v.variance_pct, v.unit_cost, v.variance_value, v.documented_qty,
              v.unexplained_qty, v.unexplained_value, v.status
         FROM ${APP}.qlt_variance_daily v
         JOIN ${APP}.inv_items i ON i.id = v.item_id
        WHERE v.branch_id = ? AND v.business_date = ?${statusCond}
        ORDER BY abs(v.variance_value) DESC LIMIT ? OFFSET ?`,
      [...binds, limit, offset],
    );
    const total = await rawRows<{ n: string }>(
      knex,
      `SELECT count(*)::text AS n FROM ${APP}.qlt_variance_daily v
        WHERE v.branch_id = ? AND v.business_date = ?${statusCond}`,
      binds,
    );

    return {
      branch_id: query.branch_id,
      business_date: query.date,
      computed: run.length > 0,
      open_orders: run.length > 0 ? run[0].open_orders : null,
      needs_review_count: run[0]?.needs_review_count ?? 0,
      items,
      total: Number(total[0]?.n ?? 0),
    };
  }

  /* ---------------- cost allocation ---------------- */

  async costAllocation(
    branchId: string,
    from: string,
    to: string,
    scope: DataScope,
  ): Promise<CostAllocation> {
    assertBranchAllowed(scope, branchId);

    if (from > to) throw validationError('from must not be after to.');

    if (addDays(from, 93) < to)
      throw validationError('The period cannot exceed 93 days.');

    const knex = this.database.getConnection();

    await loadBranch(knex, branchId);

    const num = async (sql: string, binds: unknown[]): Promise<Decimal> => {
      const r = await rawRows<{ v: string | null }>(knex, sql, binds);

      return new Decimal(r[0]?.v ?? '0');
    };
    const cogs = await num(
      `SELECT SUM(ABS(p.total_cost))::text AS v
         FROM ${APP}.pos_line_stock_movements p
         JOIN ${APP}.pos_order_lines l ON l.id = p.line_id
         JOIN ${APP}.pos_orders o ON o.id = l.order_id
        WHERE o.branch_id = ? AND o.business_date BETWEEN ? AND ? AND p.reversed_at IS NULL`,
      [branchId, from, to],
    );
    const days = await num(
      `SELECT count(*)::text AS v FROM ${APP}.qlt_variance_runs
        WHERE branch_id = ? AND business_date BETWEEN ? AND ?`,
      [branchId, from, to],
    );

    if (cogs.isZero() || days.isZero()) {
      return {
        branch_id: branchId,
        from,
        to,
        insufficient_data: true,
        message_ar: 'بيانات غير كافية لهذه الفترة',
        cogs: dec4(cogs),
        variance_days: days.toNumber(),
        categories: [],
        total_non_revenue: dec4(0),
        total_pct_of_cogs: dec2(0),
      };
    }

    const waste = await num(
      `SELECT SUM(cost_value)::text AS v FROM ${APP}.qlt_waste_logs
        WHERE branch_id = ? AND business_date BETWEEN ? AND ? AND status = 'approved'
          AND production_order_id IS NULL`,
      [branchId, from, to],
    );
    const productionLoss = await num(
      `SELECT SUM(cost_value)::text AS v FROM ${APP}.qlt_waste_logs
        WHERE branch_id = ? AND business_date BETWEEN ? AND ? AND status = 'approved'
          AND production_order_id IS NOT NULL`,
      [branchId, from, to],
    );
    const unexplained = await num(
      `SELECT SUM(GREATEST(unexplained_value, 0))::text AS v FROM ${APP}.qlt_variance_daily
        WHERE branch_id = ? AND business_date BETWEEN ? AND ?`,
      [branchId, from, to],
    );
    const mealRows = await rawRows<{ kind: string; v: string }>(
      knex,
      `SELECT kind, SUM(COALESCE(cost_value, estimated_cost))::text AS v FROM ${APP}.qlt_staff_meals
        WHERE branch_id = ? AND business_date BETWEEN ? AND ? AND status = 'approved'
        GROUP BY kind`,
      [branchId, from, to],
    );
    const meal = (k: string): Decimal =>
      new Decimal(mealRows.find((m) => m.kind === k)?.v ?? '0');
    const base = { branch_id: branchId, from, to };
    const defs: [string, Decimal, string, Record<string, string>][] = [
      ['waste', waste, '/quality/waste-logs', { ...base, status: 'approved' }],
      [
        'unexplained_variance',
        unexplained,
        '/quality/variance',
        { branch_id: branchId, date: to, status: 'needs_review' },
      ],
      [
        'staff_meals',
        meal('staff_meal'),
        '/quality/staff-meals',
        { ...base, kind: 'staff_meal', status: 'approved' },
      ],
      [
        'hospitality',
        meal('hospitality'),
        '/quality/staff-meals',
        { ...base, kind: 'hospitality', status: 'approved' },
      ],
      [
        'complimentary',
        meal('complimentary'),
        '/quality/staff-meals',
        { ...base, kind: 'complimentary', status: 'approved' },
      ],
      [
        'production_loss',
        productionLoss,
        '/quality/waste-logs',
        { ...base, status: 'approved' },
      ],
    ];
    let total = new Decimal(0);
    const categories: CostCategory[] = defs.map(
      ([key, value, route, params]) => {
        total = total.plus(value);

        return {
          key,
          value: dec4(value),
          pct_of_cogs: dec2(value.div(cogs).mul(100)),
          drilldown: { route, params },
        };
      },
    );

    return {
      branch_id: branchId,
      from,
      to,
      insufficient_data: false,
      message_ar: null,
      cogs: dec4(cogs),
      variance_days: days.toNumber(),
      categories,
      total_non_revenue: dec4(total),
      total_pct_of_cogs: dec2(total.div(cogs).mul(100)),
    };
  }

  async compare(
    branchIds: string[],
    from: string,
    to: string,
    scope: DataScope,
  ): Promise<CostAllocation[]> {
    const unique = [...new Set(branchIds)];

    if (unique.length > 10)
      throw validationError('At most 10 branches can be compared.');

    /* check every branch first: no partial leak */
    for (const id of unique) assertBranchAllowed(scope, id);

    const out: CostAllocation[] = [];

    for (const id of unique)
      out.push(await this.costAllocation(id, from, to, scope));

    return out;
  }

  /* job: yesterday of every active branch, once its local day is over */
  async computeYesterdayForAll(): Promise<number> {
    const knex = this.database.getConnection();
    const branches = await knex('branches')
      .withSchema(APP)
      .where({ status: 'active' })
      .select<{ id: string; timezone_code: string }[]>('id', 'timezone_code');
    let done = 0;

    for (const b of branches) {
      try {
        const yesterday = addDays(localDate(new Date(), b.timezone_code), -1);
        const exists = await knex('qlt_variance_runs')
          .withSchema(APP)
          .where({ branch_id: b.id, business_date: yesterday })
          .select<{ branch_id: string }[]>('branch_id')
          .first();

        if (exists) continue;

        await this.compute(b.id, yesterday, null);
        done += 1;
      } catch (error) {
        this.logger.error(
          `Variance job failed for ${b.id}: ${(error as Error).message}`,
        );
      }
    }

    return done;
  }
}

import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type { CreateLinkDto, UpdateLinkDto } from './dto/planning.dto';
import { PlansService } from './plans.service';
import {
  APP,
  assertBranchInScope,
  conflict,
  d,
  loadSettings,
  notFound,
  q,
  q1,
  qty,
  raiseAlert,
  unprocessable,
} from './planning.util';
import type { Db } from './planning.util';

export interface LinkOut {
  id: string;
  line_id: string;
  source_type: string;
  source_id: string | null;
  actual_qty: string;
  status: string | null;
  variance_cause: string | null;
  variance_note: string | null;
  synced_at: Date | null;
}

export interface PlanVsActualLine {
  line_id: string;
  recipe_id: string;
  recipe_name: string;
  plan_date: string;
  planned_qty: string;
  actual_qty: string;
  fulfillment_pct: string | null;
  state: 'not_started' | 'partial' | 'fulfilled' | 'over';
  links: LinkOut[];
}

export interface PlanVsActual {
  plan_id: string;
  date: string | null;
  planned_total: string;
  actual_total: string;
  fulfillment_pct: string | null;
  lines: PlanVsActualLine[];
}

/* real table: app.prd_orders (migration 20261105110000), actual_qty is NULL until the order is committed */

/*
 * FR-PPL-013 / 014 / 015 — links between plan lines and production
 * (BR-PPL-09: only a reference plus the synced output; BR-PPL-10:
 * fulfillment_pct uses the sum of all linked orders).
 * Production orders (PRD, built in parallel) are read-only through their
 * table when it exists; the RCP prep batches are read directly.
 */
@Injectable()
export class ExecutionService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly plans: PlansService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async lineOf(
    db: Db,
    planId: string,
    lineId: string,
  ): Promise<{ id: string; recipe_id: string; branch_id: string }> {
    const row = await q1<{ id: string; recipe_id: string; branch_id: string }>(
      db,
      `SELECT l.id, l.recipe_id, p.branch_id
         FROM ${APP}.ppl_production_plan_lines l
         JOIN ${APP}.ppl_production_plans p ON p.id = l.plan_id
        WHERE l.id = ? AND l.plan_id = ?`,
      [lineId, planId],
    );

    if (!row) throw notFound('LINE_NOT_FOUND', 'Plan line was not found.');

    return row;
  }

  async createLink(
    planId: string,
    lineId: string,
    dto: CreateLinkDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PlanVsActualLine[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status !== 'frozen') {
      throw conflict('PLAN_NOT_FROZEN', 'Only a frozen plan can be executed.');
    }

    const line = await this.lineOf(this.db(), planId, lineId);
    let actual = dto.actual_qty ?? 0;
    let status: string | null = null;

    if (dto.source_type !== 'manual' && !dto.source_id) {
      throw unprocessable('SOURCE_ID_REQUIRED', 'source_id is required.');
    }

    if (dto.source_type === 'manual' && dto.actual_qty === undefined) {
      throw unprocessable(
        'ACTUAL_QTY_REQUIRED',
        'actual_qty is required for a manual link.',
      );
    }

    if (dto.source_type === 'rcp_batch') {
      const batch = await q1<{
        recipe_id: string;
        branch_id: string | null;
        actual_qty: string;
      }>(
        this.db(),
        `SELECT recipe_id, branch_id, actual_qty::text FROM ${APP}.rcp_production_batches WHERE id = ?`,
        [dto.source_id as string],
      );

      if (!batch)
        throw notFound('BATCH_NOT_FOUND', 'Production batch was not found.');

      if (
        batch.recipe_id !== line.recipe_id ||
        batch.branch_id !== plan.branch_id
      ) {
        throw unprocessable(
          'LINK_MISMATCH',
          'The batch belongs to another recipe or branch.',
        );
      }

      actual = Number(batch.actual_qty);
      status = 'produced';
    }

    if (dto.source_type === 'prd_order') {
      const order = await q1<{
        recipe_id: string;
        branch_id: string | null;
        actual_qty: string | null;
        status: string;
      }>(
        this.db(),
        `SELECT recipe_id, branch_id, actual_qty::text, status FROM ${APP}.prd_orders WHERE id = ?`,
        [dto.source_id as string],
      );

      if (!order)
        throw notFound('ORDER_NOT_FOUND', 'Production order was not found.');

      if (
        order.recipe_id !== line.recipe_id ||
        order.branch_id !== plan.branch_id
      ) {
        throw unprocessable(
          'LINK_MISMATCH',
          'The production order belongs to another recipe or branch.',
        );
      }

      actual = order.status === 'cancelled' ? 0 : Number(order.actual_qty ?? 0);
      status = order.status;
    }

    try {
      await this.db().raw(
        `INSERT INTO ${APP}.ppl_execution_links
           (line_id, source_type, source_id, actual_qty, status, synced_at, created_by)
         VALUES (?, ?, ?, ?, ?, CASE WHEN ? = 'manual' THEN NULL ELSE now() END, ?)`,
        [
          lineId,
          dto.source_type,
          dto.source_id ?? null,
          actual,
          status,
          dto.source_type,
          user.user.id,
        ],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw conflict(
          'LINK_EXISTS',
          'This source is already linked to the line.',
        );
      }

      throw error;
    }

    return (await this.planVsActual(planId, scope)).lines;
  }

  async updateLink(
    planId: string,
    linkId: string,
    dto: UpdateLinkDto,
    scope: DataScope,
  ): Promise<PlanVsActualLine[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const link = await q1<{ id: string; source_type: string }>(
      this.db(),
      `SELECT k.id, k.source_type FROM ${APP}.ppl_execution_links k
         JOIN ${APP}.ppl_production_plan_lines l ON l.id = k.line_id
        WHERE k.id = ? AND l.plan_id = ?`,
      [linkId, planId],
    );

    if (!link)
      throw notFound('LINK_NOT_FOUND', 'Execution link was not found.');

    if (dto.actual_qty !== undefined && link.source_type !== 'manual') {
      throw unprocessable(
        'ACTUAL_FROM_SOURCE',
        'The output of a linked production document is read from it, not typed.',
      );
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_execution_links
          SET actual_qty = COALESCE(?, actual_qty), variance_cause = COALESCE(?, variance_cause),
              variance_note = COALESCE(?, variance_note)
        WHERE id = ?`,
      [
        dto.actual_qty ?? null,
        dto.variance_cause ?? null,
        dto.variance_note ?? null,
        linkId,
      ],
    );

    return (await this.planVsActual(planId, scope)).lines;
  }

  async deleteLink(
    planId: string,
    linkId: string,
    scope: DataScope,
  ): Promise<void> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const result = await this.db().raw<{ rowCount: number }>(
      `DELETE FROM ${APP}.ppl_execution_links k USING ${APP}.ppl_production_plan_lines l
        WHERE k.id = ? AND l.id = k.line_id AND l.plan_id = ?`,
      [linkId, planId],
    );

    if (result.rowCount === 0) {
      throw notFound('LINK_NOT_FOUND', 'Execution link was not found.');
    }
  }

  /* ------------------------------ sync ------------------------------ */

  async sync(planId: string, scope: DataScope): Promise<PlanVsActual> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);
    await this.syncLinks(this.db(), planId);

    return this.planVsActual(planId, scope);
  }

  /* RCP batches and PRD orders (app.prd_orders) are read directly */
  async syncLinks(db: Db, planId: string): Promise<number> {
    let updated = 0;

    const batches = await db.raw<{ rowCount: number }>(
      `UPDATE ${APP}.ppl_execution_links k
          SET actual_qty = b.actual_qty, status = 'produced', synced_at = now()
         FROM ${APP}.rcp_production_batches b, ${APP}.ppl_production_plan_lines l
        WHERE k.source_type = 'rcp_batch' AND b.id = k.source_id AND l.id = k.line_id
          AND l.plan_id = ? AND k.actual_qty IS DISTINCT FROM b.actual_qty`,
      [planId],
    );

    updated += batches.rowCount;

    const orders = await db.raw<{ rowCount: number }>(
      `UPDATE ${APP}.ppl_execution_links k
          SET actual_qty = CASE WHEN o.status = 'cancelled' THEN 0 ELSE COALESCE(o.actual_qty, 0) END,
              status = o.status, synced_at = now()
         FROM ${APP}.prd_orders o, ${APP}.ppl_production_plan_lines l
        WHERE k.source_type = 'prd_order' AND o.id = k.source_id AND l.id = k.line_id
          AND l.plan_id = ?`,
      [planId],
    );

    updated += orders.rowCount;

    return updated;
  }

  /* ------------------------------ plan vs actual -------------------- */

  async planVsActual(
    planId: string,
    scope: DataScope,
    date?: string,
  ): Promise<PlanVsActual> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const lines = await q<{
      line_id: string;
      recipe_id: string;
      recipe_name: string;
      plan_date: string;
      planned_qty: string;
    }>(
      this.db(),
      `SELECT l.id AS line_id, l.recipe_id, r.name AS recipe_name, l.plan_date::text, l.planned_qty::text
         FROM ${APP}.ppl_production_plan_lines l
         JOIN ${APP}.rcp_recipes r ON r.id = l.recipe_id
        WHERE l.plan_id = ? AND (?::date IS NULL OR l.plan_date = ?::date)
        ORDER BY l.plan_date, r.name`,
      [planId, date ?? null, date ?? null],
    );
    const links = lines.length
      ? await q<LinkOut>(
          this.db(),
          `SELECT id, line_id, source_type, source_id, actual_qty::text, status, variance_cause,
                  variance_note, synced_at
             FROM ${APP}.ppl_execution_links WHERE line_id = ANY(?::uuid[]) ORDER BY created_at`,
          [`{${lines.map((l) => l.line_id).join(',')}}`],
        )
      : [];
    let plannedTotal = new Decimal(0);
    let actualTotal = new Decimal(0);

    const out: PlanVsActualLine[] = lines.map((line) => {
      const own = links.filter((k) => k.line_id === line.line_id);
      const actual = own.reduce(
        (sum, k) => sum.plus(k.actual_qty),
        new Decimal(0),
      );
      const planned = d(line.planned_qty);

      plannedTotal = plannedTotal.plus(planned);
      actualTotal = actualTotal.plus(actual);

      let state: PlanVsActualLine['state'] = 'not_started';

      if (own.length > 0) {
        state = actual.gt(planned)
          ? 'over'
          : actual.eq(planned)
            ? 'fulfilled'
            : 'partial';
      }

      return {
        ...line,
        actual_qty: qty(actual),
        fulfillment_pct: planned.gt(0)
          ? actual.div(planned).mul(100).toFixed(2)
          : null,
        state,
        links: own,
      };
    });

    return {
      plan_id: planId,
      date: date ?? null,
      planned_total: qty(plannedTotal),
      actual_total: qty(actualTotal),
      fulfillment_pct: plannedTotal.gt(0)
        ? actualTotal.div(plannedTotal).mul(100).toFixed(2)
        : null,
      lines: out,
    };
  }

  /* ------------------------------ yield alerts ---------------------- */

  /*
   * FR-PPL-014: a recipe whose output stayed more than yield_alert_pct under
   * the plan for N periods in a row gets an alert proposing a recipe change.
   */
  async evaluateYieldAlerts(): Promise<number> {
    const settings = await loadSettings(this.db());
    const rows = await q<{
      branch_id: string;
      recipe_id: string;
      plan_date: string;
      planned: string;
      actual: string;
    }>(
      this.db(),
      `SELECT p.branch_id, l.recipe_id, l.plan_date::text, l.planned_qty::text AS planned,
              COALESCE(sum(k.actual_qty), 0)::text AS actual
         FROM ${APP}.ppl_production_plan_lines l
         JOIN ${APP}.ppl_production_plans p ON p.id = l.plan_id
         JOIN ${APP}.ppl_execution_links k ON k.line_id = l.id
        WHERE p.status IN ('frozen', 'closed') AND l.plan_date < CURRENT_DATE
          AND l.plan_date >= CURRENT_DATE - 60 AND l.planned_qty > 0
        GROUP BY p.branch_id, l.recipe_id, l.plan_date, l.planned_qty
        ORDER BY l.plan_date DESC`,
    );
    const groups = new Map<string, typeof rows>();

    for (const row of rows) {
      const key = `${row.branch_id}|${row.recipe_id}`;

      groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    let raised = 0;

    for (const [, list] of groups) {
      const recent = list.slice(0, settings.yield_alert_periods);

      if (recent.length < settings.yield_alert_periods) continue;

      const allUnder = recent.every((r) =>
        d(r.actual)
          .div(r.planned)
          .mul(100)
          .lt(d(100).minus(settings.yield_alert_pct)),
      );

      if (!allUnder) continue;

      const first = recent[0];

      if (!first) continue;

      await raiseAlert(this.db(), {
        alert_type: 'yield_deviation',
        severity: 'warning',
        branch_id: first.branch_id,
        recipe_id: first.recipe_id,
        ref_id: null,
        message: `Output stayed more than ${settings.yield_alert_pct}% below plan for ${settings.yield_alert_periods} periods: consider a recipe change proposal.`,
        payload: { periods: recent.map((r) => r.plan_date) },
        dedupe_key: `yield:${first.branch_id}:${first.recipe_id}:${first.plan_date}`,
      });
      raised += 1;
    }

    return raised;
  }
}

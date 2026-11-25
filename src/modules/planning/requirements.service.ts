import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { applyPurchaseConstraints, BomError, explodeBom } from './bom-engine';
import type { RecipeSnapshotPayload, RequirementRow } from './bom-engine';
import type {
  ConvertSuggestionDto,
  DismissSuggestionDto,
} from './dto/planning.dto';
import { PlansService } from './plans.service';
import {
  APP,
  addDays,
  assertBranchInScope,
  conflict,
  d,
  daysBetween,
  loadSettings,
  notFound,
  q,
  q1,
  qty,
  today,
  unprocessable,
} from './planning.util';
import type { Db } from './planning.util';

export interface RequirementOut {
  item_id: string;
  item_name: string;
  sku: string;
  uom_id: string;
  kind: string;
  level: number;
  gross_qty: string;
  stock_qty: string;
  incoming_qty: string;
  net_qty: string;
  needed_date: string;
}

export interface SuggestionOut {
  id: string;
  plan_id: string;
  kind: string;
  item_id: string;
  item_name: string;
  branch_id: string;
  from_branch_id: string | null;
  supplier_id: string | null;
  shortage_qty: string;
  suggested_qty: string;
  needed_date: string;
  order_by_date: string | null;
  flags: string[];
  status: string;
  converted_ref_type: string | null;
  converted_ref_id: string | null;
}

interface ItemMetaRow {
  item_id: string;
  base_uom_id: string;
  reorder_level: string | null;
  batch_size: string | null;
  shelf_life_days: number | null;
  p_min_order_qty: string | null;
  p_lead_time_days: number | null;
}

/*
 * FR-PPL-006 / 007 / 008 / 009 — multi-level BOM explosion on the frozen
 * snapshot, net requirement against the stock of the plan branch (BR-PPL-05),
 * and purchase / transfer suggestions with transfer before purchase
 * (BR-PPL-06) and batch / MOQ / shelf-life rounding (BR-PPL-07).
 * Suggestions are records only; creating the real PO / transfer is a manual
 * (or later wired) step marked with `convert`.
 */
@Injectable()
export class RequirementsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly plans: PlansService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ requirements ---------------------- */

  async calculate(planId: string, scope: DataScope): Promise<RequirementOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status !== 'frozen' && plan.status !== 'closed') {
      throw conflict(
        'PLAN_NOT_FROZEN',
        'The explosion runs on the frozen recipe snapshot: freeze the plan first.',
      );
    }

    const snapshotRows = await q<{ snapshot_payload: RecipeSnapshotPayload }>(
      this.db(),
      `SELECT snapshot_payload FROM ${APP}.ppl_recipe_snapshots WHERE plan_id = ?`,
      [planId],
    );
    const snapshots = new Map<string, RecipeSnapshotPayload>();

    for (const row of snapshotRows) {
      snapshots.set(row.snapshot_payload.recipe_id, row.snapshot_payload);
    }

    const lines = await q<{
      recipe_id: string;
      plan_date: string;
      planned_qty: string;
    }>(
      this.db(),
      `SELECT recipe_id, plan_date::text, planned_qty::text
         FROM ${APP}.ppl_production_plan_lines WHERE plan_id = ? AND planned_qty > 0`,
      [planId],
    );

    const stock = await this.stockOf(this.db(), plan.branch_id);
    const incoming = await this.incomingOf(this.db(), plan.branch_id);

    let rows: RequirementRow[];

    try {
      rows = explodeBom(
        lines.map((l) => ({
          recipe_id: l.recipe_id,
          date: l.plan_date,
          qty: l.planned_qty,
        })),
        snapshots,
        stock,
        incoming,
      );
    } catch (error) {
      if (error instanceof BomError) {
        throw unprocessable(error.code, error.message);
      }

      throw error;
    }

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `DELETE FROM ${APP}.ppl_plan_requirements WHERE plan_id = ?`,
        [planId],
      );

      for (const row of rows) {
        await trx.raw(
          `INSERT INTO ${APP}.ppl_plan_requirements
             (plan_id, item_id, kind, level, gross_qty, stock_qty, incoming_qty, net_qty, needed_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::date)`,
          [
            planId,
            row.item_id,
            row.kind,
            row.level,
            qty(row.gross_qty),
            qty(row.stock_qty),
            qty(row.incoming_qty),
            qty(row.net_qty),
            row.needed_date,
          ],
        );
      }
    });

    return this.list(planId, scope);
  }

  async list(planId: string, scope: DataScope): Promise<RequirementOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    return q<RequirementOut>(
      this.db(),
      `SELECT r.item_id, i.name AS item_name, i.sku, i.base_uom_id AS uom_id, r.kind, r.level,
              r.gross_qty::text, r.stock_qty::text, r.incoming_qty::text, r.net_qty::text,
              r.needed_date::text
         FROM ${APP}.ppl_plan_requirements r
         JOIN ${APP}.inv_items i ON i.id = r.item_id
        WHERE r.plan_id = ?
        ORDER BY r.kind DESC, r.level, i.name`,
      [planId],
    );
  }

  private async stockOf(
    db: Db,
    branchId: string,
  ): Promise<Map<string, Decimal>> {
    const rows = await q<{ item_id: string; qty: string }>(
      db,
      `SELECT item_id, sum(qty_signed)::text AS qty FROM ${APP}.inv_stock_movements
        WHERE branch_id = ? GROUP BY item_id`,
      [branchId],
    );

    return new Map(rows.map((r) => [r.item_id, d(r.qty)]));
  }

  /* open purchase orders and transfers on their way (base unit only) */
  private async incomingOf(
    db: Db,
    branchId: string,
  ): Promise<Map<string, Decimal>> {
    const result = new Map<string, Decimal>();
    const orders = await q<{ item_id: string; qty: string }>(
      db,
      `SELECT l.item_id, sum(l.qty_ordered - l.qty_received)::text AS qty
         FROM ${APP}.pur_purchase_order_lines l
         JOIN ${APP}.pur_purchase_orders o ON o.id = l.order_id
         JOIN ${APP}.inv_items i ON i.id = l.item_id AND i.base_uom_id = l.uom_id
        WHERE o.branch_id = ? AND o.status IN ('approved', 'sent', 'partially_received')
          AND l.qty_ordered > l.qty_received
        GROUP BY l.item_id`,
      [branchId],
    );
    const transfers = await q<{ item_id: string; qty: string }>(
      db,
      `SELECT tl.item_id, sum(tl.requested_qty - tl.received_qty)::text AS qty
         FROM ${APP}.trf_transfer_lines tl
         JOIN ${APP}.trf_transfers t ON t.id = tl.transfer_id
         JOIN ${APP}.inv_items i ON i.id = tl.item_id AND i.base_uom_id = tl.uom_entered_id
        WHERE t.destination_branch_id = ? AND t.status IN ('approved', 'in_transit')
          AND tl.requested_qty > tl.received_qty
        GROUP BY tl.item_id`,
      [branchId],
    );

    for (const row of [...orders, ...transfers]) {
      result.set(
        row.item_id,
        (result.get(row.item_id) ?? new Decimal(0)).plus(row.qty),
      );
    }

    return result;
  }

  /* ------------------------------ suggestions ----------------------- */

  async generate(planId: string, scope: DataScope): Promise<SuggestionOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    let requirements = await this.list(planId, scope);

    if (requirements.length === 0) {
      requirements = await this.calculate(planId, scope);
    }

    const settings = await loadSettings(this.db());
    const shortages = requirements.filter(
      (r) => r.kind === 'raw' && d(r.net_qty).gt(0),
    );
    const planDays = Math.max(
      1,
      daysBetween(plan.period_start, plan.period_end) + 1,
    );

    const metaRows = shortages.length
      ? await q<ItemMetaRow>(
          this.db(),
          `SELECT i.id AS item_id, i.base_uom_id, i.reorder_level::text, p.batch_size::text,
                  p.shelf_life_days, p.min_order_qty::text AS p_min_order_qty,
                  p.lead_time_days AS p_lead_time_days
             FROM ${APP}.inv_items i
             LEFT JOIN ${APP}.ppl_item_params p ON p.item_id = i.id
            WHERE i.id = ANY(?::uuid[])`,
          [`{${shortages.map((s) => s.item_id).join(',')}}`],
        )
      : [];
    const meta = new Map(metaRows.map((m) => [m.item_id, m]));

    const donorRows = shortages.length
      ? await q<{ item_id: string; branch_id: string; bal: string }>(
          this.db(),
          `SELECT item_id, branch_id, sum(qty_signed)::text AS bal
             FROM ${APP}.inv_stock_movements
            WHERE item_id = ANY(?::uuid[]) AND branch_id IS NOT NULL AND branch_id <> ?
            GROUP BY item_id, branch_id HAVING sum(qty_signed) > 0`,
          [`{${shortages.map((s) => s.item_id).join(',')}}`, plan.branch_id],
        )
      : [];

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `DELETE FROM ${APP}.ppl_suggestions WHERE plan_id = ? AND status = 'open'`,
        [planId],
      );

      for (const shortage of shortages) {
        let remaining = d(shortage.net_qty);
        const info = meta.get(shortage.item_id);
        const reorder = d(info?.reorder_level ?? 0);

        /* BR-PPL-06: a transfer from a branch with surplus beats a purchase */
        if (settings.prefer_transfer) {
          const donors = donorRows
            .filter((r) => r.item_id === shortage.item_id)
            .map((r) => ({
              branch_id: r.branch_id,
              surplus: d(r.bal).minus(reorder),
            }))
            .filter((r) => r.surplus.gt(0))
            .sort((a, b) => b.surplus.comparedTo(a.surplus));

          for (const donor of donors) {
            if (remaining.lte(0)) break;

            const take = Decimal.min(donor.surplus, remaining);

            await trx.raw(
              `INSERT INTO ${APP}.ppl_suggestions
                 (plan_id, kind, item_id, branch_id, from_branch_id, shortage_qty, suggested_qty, needed_date)
               VALUES (?, 'transfer', ?, ?, ?, ?, ?, ?::date)`,
              [
                planId,
                shortage.item_id,
                plan.branch_id,
                donor.branch_id,
                qty(take),
                qty(take),
                shortage.needed_date,
              ],
            );
            remaining = remaining.minus(take);
          }
        }

        if (remaining.lte(0)) continue;

        const supplier = await q1<{
          supplier_id: string;
          min_order_qty: string;
          lead_time_days: number | null;
        }>(
          trx,
          `SELECT supplier_id, min_order_qty::text, lead_time_days
             FROM ${APP}.pur_supplier_items
            WHERE item_id = ? AND is_active AND uom_id = ?
              AND (valid_to IS NULL OR valid_to >= CURRENT_DATE)
            ORDER BY is_preferred DESC, agreed_price ASC NULLS LAST LIMIT 1`,
          [shortage.item_id, info?.base_uom_id ?? null],
        );

        const moq = info?.p_min_order_qty ?? supplier?.min_order_qty ?? null;
        const lead = info?.p_lead_time_days ?? supplier?.lead_time_days ?? 0;
        const constrained = applyPurchaseConstraints({
          shortage: remaining,
          batch_size: info?.batch_size ? d(info.batch_size) : null,
          min_order_qty: moq && d(moq).gt(0) ? d(moq) : null,
          shelf_life_days: info?.shelf_life_days ?? null,
          daily_need: d(shortage.gross_qty).div(planDays),
        });
        const flags = [...constrained.flags];
        const orderBy = addDays(shortage.needed_date, -lead);

        if (!supplier) flags.push('NO_SUPPLIER');
        if (orderBy < today()) flags.push('LEAD_TIME_RISK');

        await trx.raw(
          `INSERT INTO ${APP}.ppl_suggestions
             (plan_id, kind, item_id, branch_id, supplier_id, shortage_qty, suggested_qty,
              needed_date, order_by_date, flags)
           VALUES (?, 'purchase', ?, ?, ?, ?, ?, ?::date, ?::date, ?::text[])`,
          [
            planId,
            shortage.item_id,
            plan.branch_id,
            supplier?.supplier_id ?? null,
            qty(remaining),
            qty(constrained.qty),
            shortage.needed_date,
            orderBy,
            `{${flags.join(',')}}`,
          ],
        );
      }
    });

    return this.suggestions(planId, scope);
  }

  async suggestions(
    planId: string,
    scope: DataScope,
  ): Promise<SuggestionOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    return q<SuggestionOut>(
      this.db(),
      `SELECT s.id, s.plan_id, s.kind, s.item_id, i.name AS item_name, s.branch_id, s.from_branch_id,
              s.supplier_id, s.shortage_qty::text, s.suggested_qty::text, s.needed_date::text,
              s.order_by_date::text, s.flags, s.status, s.converted_ref_type, s.converted_ref_id
         FROM ${APP}.ppl_suggestions s
         JOIN ${APP}.inv_items i ON i.id = s.item_id
        WHERE s.plan_id = ?
        ORDER BY s.kind DESC, i.name`,
      [planId],
    );
  }

  private async openSuggestion(planId: string, id: string): Promise<void> {
    const row = await q1<{ status: string }>(
      this.db(),
      `SELECT status FROM ${APP}.ppl_suggestions WHERE id = ? AND plan_id = ?`,
      [id, planId],
    );

    if (!row)
      throw notFound('SUGGESTION_NOT_FOUND', 'Suggestion was not found.');

    if (row.status !== 'open') {
      throw conflict(
        'SUGGESTION_CLOSED',
        'The suggestion is already resolved.',
      );
    }
  }

  async dismiss(
    planId: string,
    id: string,
    _dto: DismissSuggestionDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<SuggestionOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);
    await this.openSuggestion(planId, id);
    await this.db().raw(
      `UPDATE ${APP}.ppl_suggestions SET status = 'dismissed', resolved_at = now(), resolved_by = ? WHERE id = ?`,
      [user.user.id, id],
    );

    return this.suggestions(planId, scope);
  }

  /* records the document the planner created from the suggestion */
  async convert(
    planId: string,
    id: string,
    dto: ConvertSuggestionDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<SuggestionOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);
    await this.openSuggestion(planId, id);
    await this.db().raw(
      `UPDATE ${APP}.ppl_suggestions
          SET status = 'converted', converted_ref_type = ?, converted_ref_id = ?,
              resolved_at = now(), resolved_by = ?
        WHERE id = ?`,
      [dto.ref_type, dto.ref_id, user.user.id, id],
    );

    return this.suggestions(planId, scope);
  }
}

import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  HistoryRow,
  LinkedTransfer,
  OrderRow,
  OverrideBatch,
  PickLineRow,
  PickStrategy,
  ProductionSettings,
  ReworkRow,
  SpoilageRow,
  SuggestedBatch,
  ToleranceRow,
  VarianceReason,
  YieldTrendRow,
} from './recipe-production-orders.types';

const S = 'app';
const SYSTEM_TOLERANCE_PCT = '5.0000';

type Db = Knex | Knex.Transaction;

interface RawSettingsRow {
  branch_id: string | null;
  rework_approval_threshold: string;
  pick_strategy: PickStrategy | null;
  require_pick_pin: boolean | null;
  default_tolerance_pct: string | null;
}

/* Q2 - undefined = keep, null = clear */
export interface SettingsPatch {
  rework_approval_threshold?: string;
  pick_strategy?: PickStrategy | null;
  require_pick_pin?: boolean | null;
  default_tolerance_pct?: string | null;
}

export async function rawRows<T>(
  db: Db,
  sql: string,
  bindings: readonly (string | number | boolean | null)[] = [],
): Promise<T[]> {
  const result: { rows: T[] } = await db.raw<{ rows: T[] }>(sql, [...bindings]);

  return result.rows;
}

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

const ORDER_COLUMNS = `
  o.id, o.order_no, o.status, o.source_type, o.recipe_id, r.name AS recipe_name,
  r.names AS recipe_names, o.pick_strategy,
  o.version_id, o.branch_id, o.warehouse_id, w.name AS warehouse_name,
  o.output_item_id, i.name AS output_item_name, o.station,
  o.planned_qty, o.qty_uom_id, o.planned_output_base_qty, o.estimated_cost,
  o.notes, o.production_batch_id, o.actual_qty, o.actual_output_base_qty,
  o.committed_by, o.committed_at, o.variance_qty, o.variance_pct, o.yield_pct,
  o.tolerance_pct_snapshot, o.tolerance_source, o.within_tolerance,
  o.variance_reason_id, o.variance_note, o.financial_impact, o.journal_status,
  o.journal_entry_id, o.closed_by, o.closed_at, o.reopen_count,
  o.cancelled_reason, o.created_by, o.created_at
`;

const ORDER_FROM = `
  ${S}.prd_orders o
  JOIN ${S}.rcp_recipes r ON r.id = o.recipe_id
  JOIN ${S}.warehouses w ON w.id = o.warehouse_id
  JOIN ${S}.inv_items i ON i.id = o.output_item_id
`;

export interface ConsumedBatch {
  batch_id: string;
  item_id: string;
  qty: string;
  unit_cost: string | null;
  batch_no: string;
}

/*
 * K2_PRD — data access of production orders.
 */
@Injectable()
export class RecipeProductionOrdersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ orders -------------------------- */

  async findOrder(db: Db, id: string): Promise<OrderRow | undefined> {
    const rows = await rawRows<OrderRow>(
      db,
      `SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = ?`,
      [id],
    );

    return rows[0];
  }

  async lockOrder(db: Db, id: string): Promise<OrderRow | undefined> {
    await rawRows<{ id: string }>(
      db,
      `SELECT id FROM ${S}.prd_orders WHERE id = ? FOR UPDATE`,
      [id],
    );

    return this.findOrder(db, id);
  }

  async findIdByClientKey(
    db: Db,
    key: string,
  ): Promise<{ id: string } | undefined> {
    const rows = await rawRows<{ id: string }>(
      db,
      `SELECT id FROM ${S}.prd_orders WHERE client_key = ?`,
      [key],
    );

    return rows[0];
  }

  async insertOrder(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('prd_orders').withSchema(S).insert(data);
  }

  async updateOrder(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('prd_orders')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async listOrders(filters: {
    status?: string;
    recipe_id?: string;
    branch_id?: string;
    from?: string;
    to?: string;
    scope: DataScope;
    limit: number;
    offset: number;
  }): Promise<{ items: OrderRow[]; total: number }> {
    const base = this.knex
      .from(`${S}.prd_orders as o`)
      .join(`${S}.rcp_recipes as r`, 'r.id', 'o.recipe_id')
      .join(`${S}.warehouses as w`, 'w.id', 'o.warehouse_id')
      .join(`${S}.inv_items as i`, 'i.id', 'o.output_item_id');

    applyBranchScope(base, 'o.branch_id', filters.scope);

    if (filters.status) void base.where('o.status', filters.status);
    if (filters.recipe_id) {
      void base.where((builder) => {
        void builder
          .where('o.recipe_id', filters.recipe_id)
          .orWhere('r.source_recipe_id', filters.recipe_id);
      });
    }
    if (filters.branch_id) void base.where('o.branch_id', filters.branch_id);
    if (filters.from)
      void base.whereRaw('o.created_at::date >= ?', [filters.from]);
    if (filters.to) void base.whereRaw('o.created_at::date <= ?', [filters.to]);

    const countRow = await first<{ total: string }>(
      base.clone().clearSelect().count({ total: '*' }),
    );
    const items = await many<OrderRow>(
      base
        .clone()
        .select(this.knex.raw(ORDER_COLUMNS.replace(/\s+/g, ' ').trim()))
        .orderBy('o.created_at', 'desc')
        .limit(filters.limit)
        .offset(filters.offset),
    );

    return { items, total: Number(countRow?.total ?? 0) };
  }

  async insertHistory(
    db: Db,
    row: {
      order_id: string;
      from_status: string | null;
      to_status: string;
      action: string;
      reason: string | null;
      actor_id: string;
    },
  ): Promise<void> {
    await db('prd_status_history').withSchema(S).insert(row);
  }

  listHistory(db: Db, orderId: string): Promise<HistoryRow[]> {
    return rawRows<HistoryRow>(
      db,
      `SELECT id, from_status, to_status, action, reason, actor_id, created_at
         FROM ${S}.prd_status_history WHERE order_id = ? ORDER BY created_at, id`,
      [orderId],
    );
  }

  /* ------------------------------ pick list ----------------------- */

  async insertPickLines(
    db: Db,
    rows: {
      order_id: string;
      inventory_item_id: string;
      required_qty: string;
      suggested_batches: string;
      sort_order: number;
    }[],
  ): Promise<void> {
    if (rows.length === 0) return;

    await db('prd_pick_lines').withSchema(S).insert(rows);
  }

  listPickLines(db: Db, orderId: string): Promise<PickLineRow[]> {
    return rawRows<PickLineRow>(
      db,
      `SELECT p.id, p.order_id, p.inventory_item_id, i.name AS item_name,
              p.required_qty, p.suggested_batches, p.status, p.picked_qty,
              p.picked_by, u.full_name AS picked_by_name, p.picked_at,
              p.pin_confirmed_at, p.override_note,
              p.override_batches, p.override_allow_expired, p.override_by, p.override_at
         FROM ${S}.prd_pick_lines p
         JOIN ${S}.inv_items i ON i.id = p.inventory_item_id
         LEFT JOIN ${S}.sec_users u ON u.id = p.picked_by
        WHERE p.order_id = ? ORDER BY p.sort_order`,
      [orderId],
    );
  }

  async findPickLine(
    db: Db,
    orderId: string,
    lineId: string,
  ): Promise<
    | {
        id: string;
        required_qty: string;
        status: string;
        inventory_item_id: string;
        suggested_batches: SuggestedBatch[];
      }
    | undefined
  > {
    const rows = await rawRows<{
      id: string;
      required_qty: string;
      status: string;
      inventory_item_id: string;
      suggested_batches: SuggestedBatch[];
    }>(
      db,
      `SELECT id, required_qty, status, inventory_item_id, suggested_batches FROM ${S}.prd_pick_lines
        WHERE id = ? AND order_id = ? FOR UPDATE`,
      [lineId, orderId],
    );

    return rows[0];
  }

  async markPicked(
    db: Db,
    lineId: string,
    data: {
      picked_qty: string;
      picked_by: string;
      override_note: string | null;
      pin_confirmed_at: Date | null;
      /* X1_REMAINING: undefined = leave the override columns alone, null = clear them */
      override?: {
        batches: OverrideBatch[] | null;
        allow_expired: boolean;
        by: string | null;
      };
    },
  ): Promise<void> {
    const { override, ...rest } = data;

    await db('prd_pick_lines')
      .withSchema(S)
      .where({ id: lineId })
      .update({
        ...rest,
        ...(override
          ? {
              override_batches: override.batches
                ? JSON.stringify(override.batches)
                : null,
              override_allow_expired: override.allow_expired,
              override_by: override.by,
              override_at: override.batches ? db.fn.now() : null,
            }
          : {}),
        status: 'picked',
        picked_at: db.fn.now(),
      });
  }

  /*
   * X1_REMAINING: the stock of one batch in the order warehouse plus the facts
   * the override check needs (item, blocked, expiry). null = no such batch.
   */
  async batchStock(
    db: Db,
    batchId: string,
    warehouseId: string,
  ): Promise<
    | {
        batch_id: string;
        item_id: string;
        batch_no: string;
        expiry_date: string;
        is_blocked: boolean;
        qty: string;
      }
    | undefined
  > {
    const rows = await rawRows<{
      batch_id: string;
      item_id: string;
      batch_no: string;
      expiry_date: string;
      is_blocked: boolean;
      qty: string;
    }>(
      db,
      `SELECT b.id AS batch_id, b.item_id, b.batch_no,
              to_char(b.expiry_date,'YYYY-MM-DD') AS expiry_date, b.is_blocked,
              COALESCE((SELECT SUM(m.qty_signed) FROM ${S}.inv_stock_movements m
                         WHERE m.batch_id = b.id AND m.warehouse_id = ?), 0)::text AS qty
         FROM ${S}.inv_batches b
        WHERE b.id = ?`,
      [warehouseId, batchId],
    );

    return rows[0];
  }

  /* the by-hand batches of the order, per ingredient item (BR-PRD-02), for the commit */
  async overridesOf(
    db: Db,
    orderId: string,
  ): Promise<Map<string, { batch_id: string; qty: string }[]>> {
    const rows = await rawRows<{
      inventory_item_id: string;
      override_batches: OverrideBatch[] | null;
    }>(
      db,
      `SELECT inventory_item_id, override_batches FROM ${S}.prd_pick_lines
        WHERE order_id = ? AND override_batches IS NOT NULL`,
      [orderId],
    );
    const out = new Map<string, { batch_id: string; qty: string }[]>();

    for (const row of rows) {
      out.set(
        row.inventory_item_id,
        (row.override_batches ?? []).map((part) => ({
          batch_id: part.batch_id,
          qty: part.qty,
        })),
      );
    }

    return out;
  }

  /*
   * FEFO suggestion: batches with stock in the warehouse, earliest expiry
   * first, until the required quantity is covered.
   */
  async suggestBatches(
    db: Db,
    warehouseId: string,
    itemId: string,
    required: string,
    strategy: PickStrategy = 'fefo',
  ): Promise<SuggestedBatch[]> {
    const rows = await rawRows<{
      batch_id: string;
      batch_no: string;
      expiry_date: string;
      qty: string;
    }>(
      db,
      `SELECT b.id AS batch_id, b.batch_no, to_char(b.expiry_date,'YYYY-MM-DD') AS expiry_date,
              SUM(m.qty_signed)::text AS qty
         FROM ${S}.inv_stock_movements m
         JOIN ${S}.inv_batches b ON b.id = m.batch_id
        WHERE m.warehouse_id = ? AND m.item_id = ? AND b.is_blocked = false
        GROUP BY b.id, b.batch_no, b.expiry_date, b.received_at
       HAVING SUM(m.qty_signed) > 0
        ORDER BY ${
          strategy === 'fifo'
            ? 'b.received_at, b.expiry_date'
            : 'b.expiry_date, b.received_at'
        }`,
      [warehouseId, itemId],
    );
    const out: SuggestedBatch[] = [];
    let remaining = Number(required);

    for (const row of rows) {
      if (remaining <= 0) break;

      const take = Math.min(remaining, Number(row.qty));

      out.push({
        batch_id: row.batch_id,
        batch_no: row.batch_no,
        expiry_date: row.expiry_date,
        qty: take.toFixed(4),
      });
      remaining -= take;
    }

    return out;
  }

  async userExists(db: Db, userId: string): Promise<boolean> {
    const rows = await rawRows<{ id: string }>(
      db,
      `SELECT id FROM ${S}.sec_users WHERE id = ?`,
      [userId],
    );

    return rows.length > 0;
  }

  /* picked_by of the pick list copied to the production lines (BR-PRD-12) */
  async copyPickedBy(db: Db, orderId: string, batchId: string): Promise<void> {
    await db.raw(
      `UPDATE ${S}.rcp_production_lines l
          SET picked_by = p.picked_by
         FROM ${S}.prd_pick_lines p
        WHERE p.order_id = ? AND l.production_id = ?
          AND l.inventory_item_id = p.inventory_item_id`,
      [orderId, batchId],
    );
  }

  /* ------------------------------ batch facts --------------------- */

  async batchFacts(
    db: Db,
    batchId: string,
  ): Promise<
    | {
        id: string;
        actual_qty: string;
        output_base_qty: string;
        yield_pct: string;
        total_cost: string;
        produced_by: string | null;
        recipe_id: string;
        source_recipe_id: string | null;
        recipe_type: string;
      }
    | undefined
  > {
    const rows = await rawRows<{
      id: string;
      actual_qty: string;
      output_base_qty: string;
      yield_pct: string;
      total_cost: string;
      produced_by: string | null;
      recipe_id: string;
      source_recipe_id: string | null;
      recipe_type: string;
    }>(
      db,
      `SELECT p.id, p.actual_qty, p.output_base_qty, p.yield_pct, p.total_cost,
              p.produced_by, p.recipe_id, r.source_recipe_id, r.recipe_type
         FROM ${S}.rcp_production_batches p
         JOIN ${S}.rcp_recipes r ON r.id = p.recipe_id
        WHERE p.id = ?`,
      [batchId],
    );

    return rows[0];
  }

  /* batches really consumed by the production batch (BR-PRD-07) */
  consumedBatches(db: Db, batchId: string): Promise<ConsumedBatch[]> {
    return rawRows<ConsumedBatch>(
      db,
      `SELECT m.batch_id, m.item_id, (-SUM(m.qty_signed))::text AS qty,
              b.unit_cost::text AS unit_cost, b.batch_no
         FROM ${S}.inv_stock_movements m
         JOIN ${S}.inv_batches b ON b.id = m.batch_id
        WHERE m.source_type = 'rcp_production' AND m.source_ref_id = ?
          AND m.qty_signed < 0 AND m.batch_id IS NOT NULL
        GROUP BY m.batch_id, m.item_id, b.unit_cost, b.batch_no`,
      [batchId],
    );
  }

  async supplierOfBatch(
    db: Db,
    batchId: string,
  ): Promise<{ id: string; name: string } | undefined> {
    const rows = await rawRows<{ id: string; name: string }>(
      db,
      `SELECT s.id, s.name
         FROM ${S}.inv_stock_movements m
         JOIN ${S}.pur_suppliers s ON s.id = m.supplier_id
        WHERE m.batch_id = ? AND m.supplier_id IS NOT NULL
        ORDER BY m.created_at LIMIT 1`,
      [batchId],
    );

    return rows[0];
  }

  async itemMovingCost(db: Db, itemId: string): Promise<string> {
    const rows = await rawRows<{ c: string }>(
      db,
      `SELECT moving_avg_cost::text AS c FROM ${S}.inv_items WHERE id = ?`,
      [itemId],
    );

    return rows[0]?.c ?? '0';
  }

  /* ------------------------------ spoilage ------------------------ */

  async insertSpoilage(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('prd_order_spoilage').withSchema(S).insert(data);
  }

  listSpoilage(db: Db, orderId: string): Promise<SpoilageRow[]> {
    return rawRows<SpoilageRow>(
      db,
      `SELECT sp.id, sp.order_id, sp.reason_id, rs.code AS reason_code,
              rs.category AS reason_category, rs.gl_mapping_key,
              sp.inventory_item_id, i.name AS item_name, sp.batch_id,
              b.batch_no, sp.supplier_id, s.name AS supplier_name,
              sp.qty, sp.unit_cost, sp.amount, sp.notes, sp.created_at
         FROM ${S}.prd_order_spoilage sp
         JOIN ${S}.prd_variance_reasons rs ON rs.id = sp.reason_id
         JOIN ${S}.inv_items i ON i.id = sp.inventory_item_id
         LEFT JOIN ${S}.inv_batches b ON b.id = sp.batch_id
         LEFT JOIN ${S}.pur_suppliers s ON s.id = sp.supplier_id
        WHERE sp.order_id = ? ORDER BY sp.created_at`,
      [orderId],
    );
  }

  async deleteSpoilage(
    db: Db,
    orderId: string,
    spoilageId: string,
  ): Promise<number> {
    return db('prd_order_spoilage')
      .withSchema(S)
      .where({ id: spoilageId, order_id: orderId })
      .delete();
  }

  /* ------------------------------ reasons ------------------------- */

  async findReason(db: Db, id: string): Promise<VarianceReason | undefined> {
    const rows = await rawRows<VarianceReason>(
      db,
      `SELECT id, code, name_ar, name_en, category, requires_batch,
              gl_mapping_key, is_active
         FROM ${S}.prd_variance_reasons WHERE id = ?`,
      [id],
    );

    return rows[0];
  }

  listReasons(db: Db, activeOnly: boolean): Promise<VarianceReason[]> {
    return rawRows<VarianceReason>(
      db,
      `SELECT id, code, name_ar, name_en, category, requires_batch,
              gl_mapping_key, is_active
         FROM ${S}.prd_variance_reasons
        ${activeOnly ? 'WHERE is_active = true' : ''} ORDER BY code`,
    );
  }

  async upsertReason(
    db: Db,
    data: {
      code: string;
      name_ar: string;
      name_en: string;
      category: string;
      requires_batch: boolean;
      gl_mapping_key: string;
      is_active: boolean;
    },
  ): Promise<void> {
    await db('prd_variance_reasons')
      .withSchema(S)
      .insert(data)
      .onConflict('code')
      .merge();
  }

  /* ------------------------------ tolerances ---------------------- */

  listTolerances(db: Db): Promise<ToleranceRow[]> {
    return rawRows<ToleranceRow>(
      db,
      `SELECT id, scope_type, scope_ref, category_key, tolerance_pct::text AS tolerance_pct, is_active
         FROM ${S}.prd_tolerances ORDER BY scope_type, category_key`,
    );
  }

  async upsertTolerance(
    db: Db,
    data: {
      scope_type: string;
      scope_ref: string | null;
      category_key: string | null;
      tolerance_pct: string;
      updated_by: string;
    },
  ): Promise<void> {
    await db.raw(
      `INSERT INTO ${S}.prd_tolerances
         (scope_type, scope_ref, category_key, tolerance_pct, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (scope_type,
         COALESCE(scope_ref, '00000000-0000-0000-0000-000000000000'::uuid),
         COALESCE(category_key, ''))
       DO UPDATE SET tolerance_pct = EXCLUDED.tolerance_pct,
                     is_active = true, updated_by = EXCLUDED.updated_by,
                     updated_at = now()`,
      [
        data.scope_type,
        data.scope_ref,
        data.category_key,
        data.tolerance_pct,
        data.updated_by,
      ],
    );
  }

  async deleteTolerance(db: Db, id: string): Promise<number> {
    return db('prd_tolerances').withSchema(S).where({ id }).delete();
  }

  async toleranceFor(
    db: Db,
    scopeType: string,
    scopeRefs: string[],
    categoryKey: string | null,
  ): Promise<string | undefined> {
    const rows = await rawRows<{ p: string }>(
      db,
      `SELECT tolerance_pct::text AS p FROM ${S}.prd_tolerances
        WHERE is_active = true AND scope_type = ?
          AND (${
            scopeRefs.length > 0
              ? `scope_ref IN (${scopeRefs.map(() => '?').join(',')})`
              : 'scope_ref IS NULL'
          })
          AND (?::text IS NULL OR category_key = ?::text)
        LIMIT 1`,
      [scopeType, ...scopeRefs, categoryKey, categoryKey],
    );

    return rows[0]?.p;
  }

  /* ------------------------------ settings ------------------------ */

  /*
   * The settings row of the branch (own row) or of the restaurant, with the
   * effective values (branch value, else restaurant value, else default).
   */
  async settingsFor(
    db: Db,
    branchId: string | null,
  ): Promise<ProductionSettings> {
    const all = await this.listSettings(db);

    return (
      all.find((row) => branchId !== null && row.branch_id === branchId) ??
      all.find((row) => row.branch_id === null) ??
      this.withEffective(
        {
          branch_id: null,
          rework_approval_threshold: '50.0000',
          pick_strategy: null,
          require_pick_pin: null,
          default_tolerance_pct: null,
        },
        undefined,
      )
    );
  }

  private withEffective(
    row: RawSettingsRow,
    tenant: RawSettingsRow | undefined,
  ): ProductionSettings {
    return {
      ...row,
      effective_pick_strategy:
        row.pick_strategy ?? tenant?.pick_strategy ?? 'fefo',
      effective_require_pick_pin:
        row.require_pick_pin ?? tenant?.require_pick_pin ?? true,
      effective_tolerance_pct:
        row.default_tolerance_pct ??
        tenant?.default_tolerance_pct ??
        SYSTEM_TOLERANCE_PCT,
    };
  }

  async listSettings(db: Db): Promise<ProductionSettings[]> {
    const rows = await rawRows<RawSettingsRow>(
      db,
      `SELECT s.branch_id, s.rework_approval_threshold::text AS rework_approval_threshold,
              s.pick_strategy, s.require_pick_pin,
              (SELECT t.tolerance_pct::text FROM ${S}.prd_tolerances t
                WHERE t.is_active = true
                  AND ((s.branch_id IS NULL AND t.scope_type = 'tenant')
                    OR (s.branch_id IS NOT NULL AND t.scope_type = 'branch'
                        AND t.scope_ref = s.branch_id))
                LIMIT 1) AS default_tolerance_pct
         FROM ${S}.prd_settings s ORDER BY s.branch_id NULLS FIRST`,
    );
    const tenant = rows.find((row) => row.branch_id === null);

    return rows.map((row) => this.withEffective(row, tenant));
  }

  /*
   * Q2 - patch semantics: a field that is undefined stays as it is, null
   * clears the value (inherit / default).
   */
  async upsertSettings(
    db: Db,
    branchId: string | null,
    patch: SettingsPatch,
    actor: string,
  ): Promise<void> {
    const current = await rawRows<RawSettingsRow>(
      db,
      `SELECT branch_id, rework_approval_threshold::text AS rework_approval_threshold,
              pick_strategy, require_pick_pin, NULL::text AS default_tolerance_pct
         FROM ${S}.prd_settings
        WHERE branch_id IS NOT DISTINCT FROM ?::uuid`,
      [branchId],
    );
    const tenant = await rawRows<{ rework_approval_threshold: string }>(
      db,
      `SELECT rework_approval_threshold::text AS rework_approval_threshold
         FROM ${S}.prd_settings WHERE branch_id IS NULL`,
    );
    const existing = current[0];
    const threshold =
      patch.rework_approval_threshold ??
      existing?.rework_approval_threshold ??
      tenant[0]?.rework_approval_threshold ??
      '50.0000';
    const strategy =
      patch.pick_strategy !== undefined
        ? patch.pick_strategy
        : (existing?.pick_strategy ?? null);
    const requirePin =
      patch.require_pick_pin !== undefined
        ? patch.require_pick_pin
        : (existing?.require_pick_pin ?? null);

    await db.raw(
      `INSERT INTO ${S}.prd_settings
         (branch_id, rework_approval_threshold, pick_strategy, require_pick_pin, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
       DO UPDATE SET rework_approval_threshold = EXCLUDED.rework_approval_threshold,
                     pick_strategy = EXCLUDED.pick_strategy,
                     require_pick_pin = EXCLUDED.require_pick_pin,
                     updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [branchId, threshold, strategy, requirePin, actor],
    );

    if (patch.default_tolerance_pct === null) {
      await db.raw(
        `DELETE FROM ${S}.prd_tolerances
          WHERE scope_type = ? AND scope_ref IS NOT DISTINCT FROM ?::uuid
            AND category_key IS NULL`,
        [branchId === null ? 'tenant' : 'branch', branchId],
      );
    } else if (patch.default_tolerance_pct !== undefined) {
      await this.upsertTolerance(db, {
        scope_type: branchId === null ? 'tenant' : 'branch',
        scope_ref: branchId,
        category_key: null,
        tolerance_pct: patch.default_tolerance_pct,
        updated_by: actor,
      });
    }
  }

  /* ------------------------------ PIN confirmation ---------------- */

  async findPinUser(
    db: Db,
    userId: string,
  ): Promise<
    | {
        id: string;
        full_name: string;
        status: string;
        pin_hash: string | null;
      }
    | undefined
  > {
    const rows = await rawRows<{
      id: string;
      full_name: string;
      status: string;
      pin_hash: string | null;
    }>(
      db,
      `SELECT id, full_name, status, pin_hash FROM ${S}.sec_users WHERE id = ?`,
      [userId],
    );

    return rows[0];
  }

  /*
   * Wrong PINs of the user since their last good one inside the window
   * (newest first, at most `limit`).
   */
  async recentPinFailures(
    db: Db,
    userId: string,
    windowMinutes: number,
    limit: number,
  ): Promise<Date[]> {
    const rows = await rawRows<{ created_at: Date }>(
      db,
      `SELECT f.created_at
         FROM ${S}.prd_pin_attempts f
        WHERE f.user_id = ? AND f.success = false
          AND f.created_at > now() - make_interval(mins => ?::int)
          AND f.created_at > coalesce(
                (SELECT max(s.created_at) FROM ${S}.prd_pin_attempts s
                  WHERE s.user_id = f.user_id AND s.success = true),
                '-infinity'::timestamptz)
        ORDER BY f.created_at DESC
        LIMIT ?`,
      [userId, windowMinutes, limit],
    );

    return rows.map((row) => row.created_at);
  }

  async recordPinAttempt(
    db: Db,
    data: {
      user_id: string;
      order_id: string | null;
      success: boolean;
      reason: string | null;
      created_by: string | null;
    },
  ): Promise<void> {
    await db('prd_pin_attempts').withSchema(S).insert(data);
  }

  /* a manager clears the lock-out of a user (wrong PINs are forgotten) */
  async clearPinFailures(db: Db, userId: string): Promise<number> {
    return db('prd_pin_attempts')
      .withSchema(S)
      .where({ user_id: userId, success: false })
      .delete();
  }

  /* ------------------------------ reworks ------------------------- */

  private reworkSelect(where: string): string {
    return `SELECT rw.id, rw.rework_no, rw.order_id, rw.branch_id, rw.warehouse_id,
              rw.source_item_id, si.name AS source_item_name,
              rw.target_item_id, ti.name AS target_item_name,
              rw.source_qty, rw.target_qty,
              to_char(rw.expiry_date,'YYYY-MM-DD') AS expiry_date,
              rw.value_amount, rw.threshold_snapshot, rw.status, rw.reason,
              rw.requested_by, rw.requested_at, rw.decided_by, rw.decided_at,
              rw.decision_note, rw.location_id
         FROM ${S}.prd_reworks rw
         JOIN ${S}.inv_items si ON si.id = rw.source_item_id
         JOIN ${S}.inv_items ti ON ti.id = rw.target_item_id
        WHERE ${where}`;
  }

  async findRework(
    db: Db,
    id: string,
    lock = false,
  ): Promise<ReworkRow | undefined> {
    if (lock) {
      await rawRows<{ id: string }>(
        db,
        `SELECT id FROM ${S}.prd_reworks WHERE id = ? FOR UPDATE`,
        [id],
      );
    }

    const rows = await rawRows<ReworkRow>(db, this.reworkSelect('rw.id = ?'), [
      id,
    ]);

    return rows[0];
  }

  listReworks(
    db: Db,
    filters: { order_id?: string; status?: string },
  ): Promise<ReworkRow[]> {
    const conds: string[] = ['true'];
    const binds: string[] = [];

    if (filters.order_id) {
      conds.push('rw.order_id = ?');
      binds.push(filters.order_id);
    }
    if (filters.status) {
      conds.push('rw.status = ?');
      binds.push(filters.status);
    }

    return rawRows<ReworkRow>(
      db,
      `${this.reworkSelect(conds.join(' AND '))} ORDER BY rw.requested_at DESC`,
      binds,
    );
  }

  async insertRework(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('prd_reworks').withSchema(S).insert(data);
  }

  async decideRework(
    db: Db,
    id: string,
    status: string,
    actor: string,
    note: string | null,
  ): Promise<void> {
    await db('prd_reworks').withSchema(S).where({ id }).update({
      status,
      decided_by: actor,
      decided_at: db.fn.now(),
      decision_note: note,
    });
  }

  async appliedReworkValue(db: Db, orderId: string): Promise<string> {
    const rows = await rawRows<{ v: string }>(
      db,
      `SELECT COALESCE(SUM(value_amount), 0)::text AS v
         FROM ${S}.prd_reworks WHERE order_id = ? AND status = 'applied'`,
      [orderId],
    );

    return rows[0]?.v ?? '0';
  }

  /* ------------------------------ transfers ----------------------- */

  async findTransfer(
    db: Db,
    id: string,
  ): Promise<
    { id: string; source_warehouse_id: string; status: string } | undefined
  > {
    const rows = await rawRows<{
      id: string;
      source_warehouse_id: string;
      status: string;
    }>(
      db,
      `SELECT id, source_warehouse_id, status FROM ${S}.trf_transfers WHERE id = ?`,
      [id],
    );

    return rows[0];
  }

  async linkTransfer(
    db: Db,
    orderId: string,
    transferId: string,
    actor: string,
  ): Promise<void> {
    await db('prd_order_transfers')
      .withSchema(S)
      .insert({ order_id: orderId, transfer_id: transferId, linked_by: actor })
      .onConflict(['order_id', 'transfer_id'])
      .ignore();
  }

  async unlinkTransfer(
    db: Db,
    orderId: string,
    transferId: string,
  ): Promise<number> {
    return db('prd_order_transfers')
      .withSchema(S)
      .where({ order_id: orderId, transfer_id: transferId })
      .delete();
  }

  listTransfers(db: Db, orderId: string): Promise<LinkedTransfer[]> {
    return rawRows<LinkedTransfer>(
      db,
      `SELECT ot.transfer_id, t.transfer_number, t.status,
              t.destination_warehouse_id, ot.linked_at
         FROM ${S}.prd_order_transfers ot
         JOIN ${S}.trf_transfers t ON t.id = ot.transfer_id
        WHERE ot.order_id = ? ORDER BY ot.linked_at`,
      [orderId],
    );
  }

  /* ------------------------------ journals ------------------------ */

  async insertJournal(
    db: Db,
    orderId: string,
    entryId: string,
    kind: 'close' | 'reversal',
    amount: string,
  ): Promise<void> {
    await db('prd_order_journals')
      .withSchema(S)
      .insert({ order_id: orderId, entry_id: entryId, kind, amount });
  }

  async baseCurrency(db: Db): Promise<string> {
    const rows = await rawRows<{ currency_code: string }>(
      db,
      `SELECT currency_code FROM ${S}.restaurant_profile LIMIT 1`,
    );

    return (rows[0]?.currency_code ?? 'JOD').toUpperCase();
  }

  async batchIsReversed(db: Db, batchId: string): Promise<boolean> {
    const rows = await rawRows<{ reversed: boolean }>(
      db,
      `SELECT (reversed_at IS NOT NULL) AS reversed
         FROM ${S}.rcp_production_batches WHERE id = ?`,
      [batchId],
    );

    return rows[0]?.reversed === true;
  }

  /* ------------------------------ reports ------------------------- */

  yieldTrend(
    db: Db,
    filters: {
      group_by: 'recipe' | 'chef' | 'station';
      period: 'day' | 'week' | 'month';
      branch_id?: string;
      recipe_id?: string;
      from?: string;
      to?: string;
      scope: DataScope;
    },
  ): Promise<YieldTrendRow[]> {
    const keyExpr =
      filters.group_by === 'recipe'
        ? `COALESCE(r.source_recipe_id, o.recipe_id)::text`
        : filters.group_by === 'chef'
          ? `COALESCE(o.committed_by::text, 'unknown')`
          : `COALESCE(o.station, 'unassigned')`;
    const nameExpr =
      filters.group_by === 'recipe'
        ? `COALESCE(sr.name, r.name)`
        : filters.group_by === 'chef'
          ? `COALESCE(u.full_name, 'unknown')`
          : `COALESCE(o.station, 'unassigned')`;
    const conds: string[] = [
      `o.status = 'closed'`,
      /* E1: an order whose batch was reversed is not a real yield */
      `NOT EXISTS (SELECT 1 FROM ${S}.rcp_production_batches pb
                    WHERE pb.id = o.production_batch_id AND pb.reversed_at IS NOT NULL)`,
    ];
    const binds: string[] = [];

    if (!filters.scope.all_branches) {
      if (filters.scope.branch_ids.length === 0) {
        conds.push('false');
      } else {
        conds.push(
          `o.branch_id IN (${filters.scope.branch_ids.map(() => '?').join(',')})`,
        );
        binds.push(...filters.scope.branch_ids);
      }
    } else if (filters.scope.excluded_branch_ids.length > 0) {
      conds.push(
        `(o.branch_id IS NULL OR o.branch_id NOT IN (${filters.scope.excluded_branch_ids.map(() => '?').join(',')}))`,
      );
      binds.push(...filters.scope.excluded_branch_ids);
    }
    if (filters.branch_id) {
      conds.push('o.branch_id = ?');
      binds.push(filters.branch_id);
    }
    if (filters.recipe_id) {
      conds.push('(o.recipe_id = ? OR r.source_recipe_id = ?)');
      binds.push(filters.recipe_id, filters.recipe_id);
    }
    if (filters.from) {
      conds.push('o.closed_at::date >= ?');
      binds.push(filters.from);
    }
    if (filters.to) {
      conds.push('o.closed_at::date <= ?');
      binds.push(filters.to);
    }

    return rawRows<YieldTrendRow>(
      db,
      `SELECT ${keyExpr} AS group_key, ${nameExpr} AS group_name,
              to_char(date_trunc('${filters.period}', o.closed_at), 'YYYY-MM-DD') AS period,
              COUNT(*)::int AS orders,
              ROUND(AVG(o.yield_pct), 4)::text AS avg_yield_pct,
              ROUND(AVG(o.variance_pct), 4)::text AS avg_variance_pct,
              COUNT(*) FILTER (WHERE o.within_tolerance = false)::int AS out_of_tolerance,
              COALESCE(SUM(o.financial_impact), 0)::text AS financial_impact
         FROM ${S}.prd_orders o
         JOIN ${S}.rcp_recipes r ON r.id = o.recipe_id
         LEFT JOIN ${S}.rcp_recipes sr ON sr.id = r.source_recipe_id
         LEFT JOIN ${S}.sec_users u ON u.id = o.committed_by
        WHERE ${conds.join(' AND ')}
        GROUP BY 1, 2, 3 ORDER BY 3, 2`,
      binds,
    );
  }
}

import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  ProductionBatchRow,
  ProductionLineRow,
  ProductionWarehouse,
} from './recipe-production.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

/*
 * RCP B-4a — prepared batches.
 */
@Injectable()
export class RecipeProductionRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  findWarehouse(db: Db, id: string): Promise<ProductionWarehouse | undefined> {
    return first(
      db
        .from(`${S}.warehouses`)
        .select('id', 'name', 'branch_id', 'status')
        .where({ id }),
    );
  }

  /*
   * Stock on hand per item in one warehouse (every shelf and batch).
   */
  async onHand(
    db: Db,
    warehouseId: string,
    itemIds: string[],
  ): Promise<Map<string, string>> {
    if (itemIds.length === 0) return new Map();

    const rows = await many<{ item_id: string; qty: string }>(
      db
        .from(`${S}.inv_stock_movements`)
        .select('item_id')
        .sum({ qty: 'qty_signed' })
        .where('warehouse_id', warehouseId)
        .whereIn('item_id', itemIds)
        .groupBy('item_id'),
    );

    return new Map(rows.map((row) => [row.item_id, row.qty]));
  }

  async findItemUnits(
    db: Db,
    itemId: string,
  ): Promise<
    | {
        id: string;
        name: string;
        status: string;
        base_uom_id: string;
        base_uom_code: string;
        moving_avg_cost: string;
      }
    | undefined
  > {
    return first(
      db
        .from(`${S}.inv_items as i`)
        .join(`${S}.uom_units as u`, 'u.id', 'i.base_uom_id')
        .select(
          'i.id',
          'i.name',
          'i.status',
          'i.base_uom_id',
          'u.code as base_uom_code',
          'i.moving_avg_cost',
        )
        .where('i.id', itemId),
    );
  }

  async insertBatch(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('rcp_production_batches').withSchema(S).insert(data);
  }

  async insertLines(db: Db, rows: Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;

    await db('rcp_production_lines').withSchema(S).insert(rows);
  }

  findIdByClientKey(db: Db, key: string): Promise<{ id: string } | undefined> {
    return first(
      db
        .from(`${S}.rcp_production_batches`)
        .select('id')
        .where({ client_key: key }),
    );
  }

  private batchQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.rcp_production_batches as p`)
      .join(`${S}.rcp_recipes as r`, 'r.id', 'p.recipe_id')
      .join(`${S}.rcp_recipe_versions as v`, 'v.id', 'p.version_id')
      .join(`${S}.warehouses as w`, 'w.id', 'p.warehouse_id')
      .join(`${S}.inv_items as i`, 'i.id', 'p.output_item_id')
      .join(`${S}.uom_units as qu`, 'qu.id', 'p.qty_uom_id')
      .join(`${S}.uom_units as bu`, 'bu.id', 'i.base_uom_id')
      .leftJoin(`${S}.branches as b`, 'b.id', 'p.branch_id');
  }

  private batchColumns(query: Knex.QueryBuilder): Knex.QueryBuilder {
    return query.select(
      'p.id',
      'p.production_no',
      'p.recipe_id',
      'r.name as recipe_name',
      'r.names as recipe_names',
      'p.version_id',
      'v.version_no',
      'p.branch_id',
      'b.name as branch_name',
      'p.warehouse_id',
      'w.name as warehouse_name',
      'p.output_item_id',
      'i.name as output_item_name',
      'i.sku as output_item_sku',
      'p.planned_qty',
      'p.actual_qty',
      'p.qty_uom_id',
      'qu.code as qty_uom_code',
      'p.output_base_qty',
      'bu.code as base_uom_code',
      'p.yield_pct',
      'p.total_cost',
      'p.unit_cost',
      'p.cost_complete',
      'p.inv_batch_id',
      'p.location_id',
      this.knex.raw(`to_char(p.expiry_date, 'YYYY-MM-DD') as expiry_date`),
      'p.notes',
      'p.produced_by',
      'p.produced_at',
      'p.reversed_at',
      'p.reversed_by',
      'p.reverse_reason',
    );
  }

  /*
   * 3.5 — the stock movements of a batch, output (in) first.
   */
  productionMovements(
    db: Db,
    productionId: string,
  ): Promise<{ id: string; qty_signed: string; item_id: string }[]> {
    return many(
      db
        .from(`${S}.inv_stock_movements`)
        .select('id', 'qty_signed', 'item_id')
        .where({ source_type: 'rcp_production', source_ref_id: productionId })
        .whereNull('reversed_movement_id')
        .orderByRaw('qty_signed DESC'),
    );
  }

  async lockBatch(
    db: Db,
    id: string,
  ): Promise<{ id: string; reversed_at: Date | null } | undefined> {
    return first(
      db
        .from(`${S}.rcp_production_batches`)
        .select('id', 'reversed_at')
        .where({ id })
        .forUpdate(),
    );
  }

  async markReversed(
    db: Db,
    id: string,
    actorUserId: string,
    reason: string,
  ): Promise<void> {
    await db('rcp_production_batches').withSchema(S).where({ id }).update({
      reversed_at: db.fn.now(),
      reversed_by: actorUserId,
      reverse_reason: reason,
    });
  }

  /*
   * E1 — a closed production order whose batch is reversed gets a history
   * row (the yield report leaves it out, the order detail warns).
   */
  async noteReversedBatchOrders(
    db: Db,
    batchId: string,
    reason: string,
    actorUserId: string,
  ): Promise<void> {
    await db.raw(
      `INSERT INTO ${S}.prd_status_history
              (order_id, from_status, to_status, action, reason, actor_id)
       SELECT o.id, o.status, o.status, 'batch_reversed', ?, ?
         FROM ${S}.prd_orders o
        WHERE o.production_batch_id = ?`,
      [`Batch reversed: ${reason}`.slice(0, 500), actorUserId, batchId],
    );
  }

  async baseCurrency(db: Db): Promise<string> {
    const row = await first<{ currency_code: string }>(
      db.from(`${S}.restaurant_profile`).select('currency_code'),
    );

    return (row?.currency_code ?? 'JOD').toUpperCase();
  }

  findBatch(db: Db, id: string): Promise<ProductionBatchRow | undefined> {
    return first(this.batchColumns(this.batchQuery(db)).where('p.id', id));
  }

  listLines(db: Db, productionId: string): Promise<ProductionLineRow[]> {
    return many(
      db
        .from(`${S}.rcp_production_lines as l`)
        .join(`${S}.inv_items as i`, 'i.id', 'l.inventory_item_id')
        .join(`${S}.uom_units as u`, 'u.id', 'i.base_uom_id')
        .select(
          'l.id',
          'l.inventory_item_id',
          'i.name as item_name',
          'i.sku as item_sku',
          'l.base_qty',
          'u.code as base_uom_code',
          'l.total_cost',
        )
        .where('l.production_id', productionId)
        .orderBy('l.sort_order'),
    );
  }

  async listBatches(filters: {
    recipe_id?: string;
    warehouse_id?: string;
    branch_id?: string;
    from?: string;
    to?: string;
    scope: DataScope;
    limit: number;
    offset: number;
  }): Promise<{ items: ProductionBatchRow[]; total: number }> {
    const base = this.batchQuery(this.knex);

    applyBranchScope(base, 'p.branch_id', filters.scope);

    if (filters.recipe_id) {
      void base.where((builder) => {
        void builder
          .where('p.recipe_id', filters.recipe_id)
          .orWhere('r.source_recipe_id', filters.recipe_id);
      });
    }
    if (filters.warehouse_id)
      void base.where('p.warehouse_id', filters.warehouse_id);
    if (filters.branch_id) void base.where('p.branch_id', filters.branch_id);
    if (filters.from) {
      void base.whereRaw(
        `(p.produced_at AT TIME ZONE COALESCE((SELECT timezone FROM ${S}.restaurant_profile LIMIT 1), 'UTC'))::date >= ?`,
        [filters.from],
      );
    }
    if (filters.to) {
      void base.whereRaw(
        `(p.produced_at AT TIME ZONE COALESCE((SELECT timezone FROM ${S}.restaurant_profile LIMIT 1), 'UTC'))::date <= ?`,
        [filters.to],
      );
    }

    const countRow = await first<{ total: string }>(
      base.clone().clearSelect().count({ total: '*' }),
    );
    const items = await many<ProductionBatchRow>(
      this.batchColumns(base.clone())
        .orderBy('p.produced_at', 'desc')
        .limit(filters.limit)
        .offset(filters.offset),
    );

    return { items, total: Number(countRow?.total ?? 0) };
  }
}

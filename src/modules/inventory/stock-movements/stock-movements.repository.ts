import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { CreateInventoryBatchRecord } from '../batches/inventory-batches.types';

import type {
  AllowNegativeSettingRow,
  BatchCostRow,
  BatchRemainingRow,
  CreateStockMovementRecord,
  ItemWarehouseBalance,
  LockedItemRow,
  MovementBatchRow,
  MovementWarehouseRow,
  StockBalanceFilters,
  StockBalanceRow,
  StockMovement,
  StockMovementListFilters,
  ValuationLayerRow,
  MovementSupplierRow,
} from './stock-movements.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'inv_stock_movements';

export interface SumRow {
  qty: string | null;
}

export interface CountRow {
  count: string;
}

@Injectable()
export class StockMovementsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  getConnection(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  /*
   * FR-INV-001 — serialize concurrent movements on the same item
   * (no lost update). The lock is released when the transaction ends.
   */
  lockItem(
    trx: Knex.Transaction,
    itemId: string,
  ): Promise<LockedItemRow | undefined> {
    return trx<LockedItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'base_uom_id',
        'status',
        'allow_negative_stock',
        'costing_method',
        'moving_avg_cost',
      )
      .where({ id: itemId })
      .forUpdate()
      .first();
  }

  findItemForMovement(itemId: string): Promise<LockedItemRow | undefined> {
    return this.databaseService
      .getConnection()<LockedItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'base_uom_id',
        'status',
        'allow_negative_stock',
        'costing_method',
        'moving_avg_cost',
      )
      .where({ id: itemId })
      .first();
  }

  findWarehouse(
    trx: Knex.Transaction,
    warehouseId: string,
  ): Promise<MovementWarehouseRow | undefined> {
    return trx<MovementWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'branch_id', 'status')
      .where({ id: warehouseId })
      .first();
  }

  /*
   * Phase 3d — supplier of a receipt.
   */
  findSupplier(id: string): Promise<MovementSupplierRow | undefined> {
    return this.databaseService
      .getConnection()<MovementSupplierRow>('pur_suppliers')
      .withSchema(APP_SCHEMA)
      .select('id', 'status', 'blacklist_reason')
      .where({ id })
      .first();
  }

  findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<StockMovement | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  findByClientGeneratedId(
    clientGeneratedId: string,
    trx?: Knex.Transaction,
  ): Promise<StockMovement | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ client_generated_id: clientGeneratedId })
      .first();
  }

  /*
   * All rows of one request (FEFO split), first row first.
   */
  findByGroup(movementGroupId: string): Promise<StockMovement[]> {
    return this.databaseService
      .getConnection()<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ movement_group_id: movementGroupId })
      .orderByRaw('client_generated_id IS NULL, id');
  }

  /*
   * Project decision: negative stock needs the restaurant setting AND
   * the item flag.
   */
  async getAllowNegativeSetting(trx: Knex.Transaction): Promise<boolean> {
    const row = await trx<AllowNegativeSettingRow>('inv_settings')
      .withSchema(APP_SCHEMA)
      .select('allow_negative_stock')
      .where({ id: 1 })
      .first();

    return row?.allow_negative_stock ?? false;
  }

  findBatch(
    trx: Knex.Transaction,
    batchId: string,
  ): Promise<MovementBatchRow | undefined> {
    return trx<MovementBatchRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'item_id',
        'batch_no',
        'expiry_date',
        'is_blocked',
        'unit_cost',
      )
      .where({ id: batchId })
      .first();
  }

  findBatchesByIds(ids: string[]): Promise<MovementBatchRow[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }

    return this.databaseService
      .getConnection()<MovementBatchRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'item_id',
        'batch_no',
        'expiry_date',
        'is_blocked',
        'unit_cost',
      )
      .whereIn('id', ids);
  }

  findBatchCosts(
    trx: Knex.Transaction,
    ids: string[],
  ): Promise<BatchCostRow[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }

    return trx<BatchCostRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select('id', 'unit_cost')
      .whereIn('id', ids);
  }

  /*
   * FR-INV-006 — item quantity in all warehouses (weighted average).
   */
  async sumItem(trx: Knex.Transaction, itemId: string): Promise<string> {
    const rows = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId })
      .sum<SumRow[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  async updateItemMovingAverage(
    trx: Knex.Transaction,
    itemId: string,
    movingAvgCost: string,
  ): Promise<void> {
    await trx('inv_items').withSchema(APP_SCHEMA).where({ id: itemId }).update({
      moving_avg_cost: movingAvgCost,
      updated_at: trx.fn.now(),
    });
  }

  /*
   * FR-INV-006 — valuation layers: every batch with stock left, in all
   * warehouses visible to the user.
   */
  async findValuationLayers(
    itemId: string,
    scope: DataScope,
  ): Promise<ValuationLayerRow[]> {
    const query = this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as m`)
      .join(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'm.batch_id')
      .where('m.item_id', itemId)
      .select('b.id as batch_id', 'b.batch_no', 'b.expiry_date', 'b.unit_cost')
      .sum('m.qty_signed as qty_on_hand')
      .groupBy('b.id', 'b.batch_no', 'b.expiry_date', 'b.unit_cost')
      .havingRaw('SUM(m.qty_signed) <> 0')
      .orderBy('b.expiry_date', 'asc');

    applyBranchScope(query, 'm.branch_id', scope);

    const rows = (await query) as ValuationLayerRow[];

    return rows;
  }

  async insertBatch(
    trx: Knex.Transaction,
    data: CreateInventoryBatchRecord,
  ): Promise<string> {
    const [row] = await trx('inv_batches')
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<{ id: string }[]>('id');

    if (!row) {
      throw new Error('Failed to create batch.');
    }

    return row.id;
  }

  /*
   * FR-INV-004 — remaining quantity of every batch of the item in the
   * warehouse, in FEFO order (earliest expiry first).
   */
  async findBatchRemainings(
    trx: Knex.Transaction,
    itemId: string,
    warehouseId: string,
  ): Promise<BatchRemainingRow[]> {
    const rows = (await trx
      .from(`${APP_SCHEMA}.${TABLE_NAME} as m`)
      .join(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'm.batch_id')
      .where('m.item_id', itemId)
      .where('m.warehouse_id', warehouseId)
      .select(
        'b.id as batch_id',
        'b.batch_no',
        'b.expiry_date',
        'b.received_at',
        'b.is_blocked',
      )
      .sum('m.qty_signed as qty')
      .groupBy(
        'b.id',
        'b.batch_no',
        'b.expiry_date',
        'b.received_at',
        'b.is_blocked',
      )
      .orderBy('b.expiry_date', 'asc')
      .orderBy('b.received_at', 'asc')
      .orderBy('b.id', 'asc')) as BatchRemainingRow[];

    return rows;
  }

  async sumBatchWarehouse(
    trx: Knex.Transaction,
    batchId: string,
    warehouseId: string,
  ): Promise<string> {
    const rows = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ batch_id: batchId, warehouse_id: warehouseId })
      .sum<SumRow[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  findReversalOf(
    trx: Knex.Transaction,
    movementId: string,
  ): Promise<StockMovement | undefined> {
    return trx<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ reversed_movement_id: movementId })
      .first();
  }

  /*
   * Same condition as uq_inv_stock_movements_source_ref.
   */
  findIssueBySourceRef(
    trx: Knex.Transaction,
    sourceType: string,
    sourceRefId: string,
  ): Promise<StockMovement | undefined> {
    return trx<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        source_type: sourceType,
        source_ref_id: sourceRefId,
        movement_type: 'issue',
      })
      .first();
  }

  /*
   * FR-INV-002 — balance = SUM(qty_signed).
   */
  async sumItemWarehouse(
    trx: Knex.Transaction,
    itemId: string,
    warehouseId: string,
  ): Promise<string> {
    const rows = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId, warehouse_id: warehouseId })
      .sum<SumRow[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  async insert(
    trx: Knex.Transaction,
    data: CreateStockMovementRecord,
  ): Promise<StockMovement> {
    const [movement] = await trx<StockMovement>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    if (!movement) {
      throw new Error('Failed to create stock movement.');
    }

    return movement;
  }

  private applyMovementFilters(
    query: Knex.QueryBuilder,
    filters: StockMovementListFilters,
  ): void {
    if (filters.item_id) {
      query.where('item_id', filters.item_id);
    }

    if (filters.warehouse_id) {
      query.where('warehouse_id', filters.warehouse_id);
    }

    if (filters.batch_id) {
      query.where('batch_id', filters.batch_id);
    }

    if (filters.branch_id) {
      query.where('branch_id', filters.branch_id);
    }

    if (filters.movement_type) {
      query.where('movement_type', filters.movement_type);
    }

    if (filters.from) {
      query.where('server_received_at', '>=', filters.from);
    }

    if (filters.to) {
      query.where('server_received_at', '<=', filters.to);
    }

    /*
     * FR-SEC-004 — restrict to the user's visible branches.
     */
    applyBranchScope(query, 'branch_id', filters.scope);
  }

  async findMovements(
    filters: StockMovementListFilters,
  ): Promise<StockMovement[]> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*');

    this.applyMovementFilters(query, filters);

    const rows = (await query
      .orderBy('server_received_at', 'desc')
      .orderBy('id', 'desc')
      .limit(filters.limit)
      .offset(filters.offset)) as StockMovement[];

    return rows;
  }

  async countMovements(filters: StockMovementListFilters): Promise<number> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA);

    this.applyMovementFilters(query, filters);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  private balanceBaseQuery(filters: StockBalanceFilters): Knex.QueryBuilder {
    const query = this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as m`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'm.item_id');

    if (filters.item_id) {
      query.where('m.item_id', filters.item_id);
    }

    if (filters.branch_id) {
      query.where('m.branch_id', filters.branch_id);
    }

    if (filters.warehouse_id) {
      query.where('m.warehouse_id', filters.warehouse_id);
    }

    applyBranchScope(query, 'm.branch_id', filters.scope);

    return query;
  }

  async findBalances(filters: StockBalanceFilters): Promise<StockBalanceRow[]> {
    const rows = (await this.balanceBaseQuery(filters)
      .select(
        'm.item_id',
        'i.sku',
        'i.name as item_name',
        'i.base_uom_id',
        'm.warehouse_id',
        'm.branch_id',
      )
      .sum('m.qty_signed as qty_on_hand')
      .groupBy(
        'm.item_id',
        'i.sku',
        'i.name',
        'i.base_uom_id',
        'm.warehouse_id',
        'm.branch_id',
      )
      .orderBy('i.name', 'asc')
      .orderBy('m.warehouse_id', 'asc')
      .limit(filters.limit)
      .offset(filters.offset)) as StockBalanceRow[];

    return rows;
  }

  async countBalances(filters: StockBalanceFilters): Promise<number> {
    const grouped = this.balanceBaseQuery(filters)
      .select('m.item_id', 'm.warehouse_id')
      .groupBy('m.item_id', 'm.warehouse_id')
      .as('g');

    const rows = await this.databaseService
      .getConnection()
      .from(grouped)
      .count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async findItemWarehouseBalances(
    itemId: string,
    scope: DataScope,
  ): Promise<ItemWarehouseBalance[]> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('warehouse_id', 'branch_id')
      .sum('qty_signed as qty_on_hand')
      .where({ item_id: itemId });

    applyBranchScope(query, 'branch_id', scope);

    const rows = (await query
      .groupBy('warehouse_id', 'branch_id')
      .orderBy('warehouse_id', 'asc')) as ItemWarehouseBalance[];

    return rows;
  }
}

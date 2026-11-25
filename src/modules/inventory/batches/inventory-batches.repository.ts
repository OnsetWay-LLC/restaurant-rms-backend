import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  BatchCountRow,
  BatchItemRow,
  BatchListFilters,
  BatchWarehouseBalance,
  BatchWarehouseRow,
  InventoryBatch,
} from './inventory-batches.types';

const APP_SCHEMA = 'app';

@Injectable()
export class InventoryBatchesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  getConnection(): Knex {
    return this.databaseService.getConnection();
  }

  findById(id: string): Promise<InventoryBatch | undefined> {
    return this.databaseService
      .getConnection()<InventoryBatch>('inv_batches')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  /*
   * First incoming movement of the batch → how it entered the stock.
   */
  async findReceiveInfo(batchId: string): Promise<{
    movement_type: string;
    supplier_id: string | null;
    supplier_name: string | null;
    qty_signed: string;
  } | null> {
    const row = await this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .leftJoin(`${APP_SCHEMA}.pur_suppliers as s`, 's.id', 'm.supplier_id')
      .select(
        'm.movement_type',
        'm.supplier_id',
        's.name as supplier_name',
        'm.qty_signed',
      )
      .where('m.batch_id', batchId)
      .where('m.qty_signed', '>', 0)
      .orderBy('m.server_received_at', 'asc')
      .orderBy('m.id', 'asc')
      .first<
        | {
            movement_type: string;
            supplier_id: string | null;
            supplier_name: string | null;
            qty_signed: string;
          }
        | undefined
      >();

    return row ?? null;
  }

  findItemInfo(itemId: string): Promise<BatchItemRow | undefined> {
    return this.databaseService
      .getConnection()<BatchItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'sku', 'name as item_name', 'base_uom_id')
      .where({ id: itemId })
      .first();
  }

  /*
   * Batch quantity per warehouse, limited to the user's branches.
   * Warehouses where the batch is back to 0 are still listed.
   */
  async findWarehouseBalances(
    batchId: string,
    scope: DataScope,
  ): Promise<BatchWarehouseBalance[]> {
    const query = this.databaseService
      .getConnection()('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('warehouse_id', 'branch_id')
      .sum('qty_signed as qty_on_hand')
      .where({ batch_id: batchId });

    applyBranchScope(query, 'branch_id', scope);

    const rows = (await query
      .groupBy('warehouse_id', 'branch_id')
      .orderBy('warehouse_id', 'asc')) as BatchWarehouseBalance[];

    return rows;
  }

  async setBlocked(
    id: string,
    blocked: boolean,
    reason: string | null,
    actorUserId: string,
  ): Promise<InventoryBatch | undefined> {
    const knex = this.databaseService.getConnection();

    const [row] = await knex('inv_batches')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(
        blocked
          ? {
              is_blocked: true,
              blocked_reason: reason,
              blocked_at: knex.fn.now(),
              blocked_by: actorUserId,
            }
          : {
              is_blocked: false,
              blocked_reason: null,
              blocked_at: null,
              blocked_by: null,
            },
      )
      .returning<InventoryBatch[]>('*');

    return row;
  }

  /*
   * (batch, warehouse) rows with the derived status.
   * Status/days are computed in SQL so they can be filtered and paged.
   */
  private listQuery(filters: BatchListFilters): Knex.QueryBuilder {
    const knex = this.databaseService.getConnection();

    const grouped = knex
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .join(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'm.batch_id')
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'b.item_id')
      .select(
        'b.id as batch_id',
        'b.item_id',
        'i.sku',
        'i.name as item_name',
        'i.base_uom_id',
        'b.batch_no',
        'b.supplier_batch_ref',
        'b.expiry_date',
        'b.received_at',
        'b.qty_received',
        'b.is_blocked',
        'b.blocked_reason',
        'm.warehouse_id',
        'm.branch_id',
      )
      .sum('m.qty_signed as qty_on_hand')
      .groupBy(
        'b.id',
        'b.item_id',
        'i.sku',
        'i.name',
        'i.base_uom_id',
        'b.batch_no',
        'b.supplier_batch_ref',
        'b.expiry_date',
        'b.received_at',
        'b.qty_received',
        'b.is_blocked',
        'b.blocked_reason',
        'm.warehouse_id',
        'm.branch_id',
      );

    if (filters.item_id) {
      grouped.where('b.item_id', filters.item_id);
    }

    if (filters.warehouse_id) {
      grouped.where('m.warehouse_id', filters.warehouse_id);
    }

    if (filters.branch_id) {
      grouped.where('m.branch_id', filters.branch_id);
    }

    applyBranchScope(grouped, 'm.branch_id', filters.scope);

    const withStatus = knex.from(grouped.as('x')).select(
      'x.*',
      knex.raw('(x.expiry_date - ?::date) AS days_to_expiry', [filters.today]),
      knex.raw(
        `CASE
             WHEN x.is_blocked THEN 'blocked'
             WHEN x.qty_on_hand <= 0 THEN 'depleted'
             WHEN x.expiry_date < ?::date THEN 'expired'
             WHEN x.expiry_date <= (?::date + ?::int) THEN 'near_expiry'
             ELSE 'active'
           END AS status`,
        [filters.today, filters.today, filters.near_expiry_days],
      ),
    );

    const query = knex.from(withStatus.as('y'));

    if (filters.status) {
      query.where('y.status', filters.status);
    } else if (!filters.include_depleted) {
      query.whereNot('y.status', 'depleted');
    }

    if (filters.expiring_within_days !== undefined) {
      query
        .where('y.days_to_expiry', '<=', filters.expiring_within_days)
        .where('y.qty_on_hand', '>', 0);
    }

    return query;
  }

  async findPage(filters: BatchListFilters): Promise<BatchWarehouseRow[]> {
    const rows = (await this.listQuery(filters)
      .select('y.*')
      .orderBy('y.expiry_date', 'asc')
      .orderBy('y.batch_no', 'asc')
      .orderBy('y.warehouse_id', 'asc')
      .limit(filters.limit)
      .offset(filters.offset)) as BatchWarehouseRow[];

    return rows;
  }

  async count(filters: BatchListFilters): Promise<number> {
    const rows =
      await this.listQuery(filters).count<BatchCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }
}

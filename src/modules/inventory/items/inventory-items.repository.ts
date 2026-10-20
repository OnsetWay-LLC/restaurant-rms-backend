import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { tryHardDelete } from '../../../common/database/hard-delete';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateInventoryItemRecord,
  InventoryItem,
  InventoryItemCountRow,
  InventoryItemListFilters,
  InventoryItemStockRow,
  UpdateInventoryItemRecord,
} from './inventory-items.types';

type InventoryItemTable = Knex.CompositeTableType<
  InventoryItem,
  CreateInventoryItemRecord
>;

@Injectable()
export class InventoryItemsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  /*
   * Shared WHERE for list + count so both always match.
   */
  private applyListFilters(
    query: Knex.QueryBuilder,
    filters: InventoryItemListFilters,
  ): void {
    const scope = filters.scope;

    if (scope && !scope.all_branches) {
      const branchIds = scope.branch_ids;

      query.where((builder) => {
        void builder.whereNull('branch_id').orWhereIn('branch_id', branchIds);
      });
    }
    if (filters.search) {
      /*
       * Escape LIKE wildcards so "%" or "_" typed by the user
       * are matched literally.
       */
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      query.where((builder) => {
        builder
          .whereRaw('sku ILIKE ?', [pattern])
          .orWhereRaw('name ILIKE ?', [pattern]);
      });
    }

    if (filters.status) {
      query.where('status', filters.status);
    }

    if (filters.branch_id) {
      query.where('branch_id', filters.branch_id);
    }
  }

  findMany(filters: InventoryItemListFilters): Promise<InventoryItem[]> {
    const knex = this.databaseService.getConnection();

    const query = knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .select('*');

    this.applyListFilters(query, filters);

    return query
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .limit(filters.limit)
      .offset(filters.offset);
  }

  async count(filters: InventoryItemListFilters): Promise<number> {
    const query = this.databaseService
      .getConnection()('inv_items')
      .withSchema('app');

    this.applyListFilters(query, filters);

    const rows = await query.count<InventoryItemCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  findById(id: string): Promise<InventoryItem | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findBySku(sku: string): Promise<InventoryItem | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .whereRaw('UPPER(sku) = UPPER(?)', [sku])
      .first();
  }

  findBySkuExcludingId(
    sku: string,
    excludeId: string,
  ): Promise<InventoryItem | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .whereRaw('UPPER(sku) = UPPER(?)', [sku])
      .whereNot({ id: excludeId })
      .first();
  }

  /*
   * Total on-hand qty (base unit) across all warehouses.
   * Used to block archiving an item that still has stock.
   */
  /*
   * true = deleted; false = had history, archived instead.
   */
  deleteOrArchive(id: string): Promise<boolean> {
    return this.databaseService.getConnection().transaction(async (trx) => {
      if (await tryHardDelete(trx, 'inv_items', id)) {
        return true;
      }

      await trx('inv_items')
        .withSchema('app')
        .where({ id })
        .update({ status: 'archived', updated_at: trx.fn.now() });

      return false;
    });
  }

  async getTotalStockQty(itemId: string): Promise<string> {
    const knex = this.databaseService.getConnection();

    const rows = await knex('inv_stock_movements')
      .withSchema('app')
      .where({ item_id: itemId })
      .sum<InventoryItemStockRow[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  async update(
    id: string,
    data: UpdateInventoryItemRecord,
  ): Promise<InventoryItem | undefined> {
    const knex = this.databaseService.getConnection();

    const [item] = await knex('inv_items')
      .withSchema('app')
      .where({ id })
      .update({
        ...data,
        updated_at: knex.fn.now(),
      })
      .returning<InventoryItem[]>('*');

    return item;
  }

  async branchExists(branchId: string): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const row = await knex('branches')
      .withSchema('app')
      .select('id')
      .where({
        id: branchId,
      })
      .first<{ id: string }>();

    return row !== undefined;
  }

  /*
   * FR-UOM-003:
   * Creating an inventory item must also create its
   * base UOM link (role = base, factor_to_base = 1).
   *
   * Both rows are written in one transaction so an item
   * can never exist without its base unit link.
   */
  async create(data: CreateInventoryItemRecord): Promise<InventoryItem> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const [item] = await trx<InventoryItemTable>('inv_items')
        .withSchema('app')
        .insert(data)
        .returning('*');

      if (!item) {
        throw new Error('Failed to create inventory item.');
      }

      await trx('uom_item_units')
        .withSchema('app')
        .insert({
          item_id: item.id,
          unit_id: item.base_uom_id,
          roles: ['base'],
          parent_item_unit_id: null,
          level_order: 0,
          factor_to_parent: 1,
          factor_to_base: 1,
          is_active: true,
        });

      return item;
    });
  }
}

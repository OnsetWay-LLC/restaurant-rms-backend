import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type {
  CreateWarehouseRecord,
  UpdateWarehouseRecord,
  Warehouse,
} from './warehouses.types';

@Injectable()
export class WarehousesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findById(id: string, trx?: Knex.Transaction): Promise<Warehouse | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findByCode(
    restaurantProfileId: string,
    code: string,
    trx?: Knex.Transaction,
  ): Promise<Warehouse | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
        code,
      })
      .first();
  }

  async countByRestaurant(
    restaurantProfileId: string,
    trx?: Knex.Transaction,
  ): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const result = await knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
        is_system: false,
      })
      .whereNot('warehouse_type', 'store')
      .whereNull('archived_at')
      .count<{ count: string }[]>('* as count');

    return Number(result[0]?.count ?? 0);
  }

  /*
   * Archived warehouses are hidden. Pending_Changes E2: branch filter
   * and the caller's data scope (parent / system warehouses have no
   * branch and need tenant scope).
   */
  async findAll(
    restaurantProfileId: string,
    filters: {
      scope: DataScope;
      branch_id?: string;
      warehouse_type?: string;
      include_system?: boolean;
      status?: 'active' | 'archived' | 'all';
    },
  ): Promise<Warehouse[]> {
    const knex = this.databaseService.getConnection();

    const query = knex('warehouses').withSchema('app').where({
      restaurant_profile_id: restaurantProfileId,
    });

    if (filters.status === 'archived') query.whereNotNull('archived_at');
    else if (filters.status !== 'all') query.whereNull('archived_at');

    if (filters.branch_id) {
      query.where('branch_id', filters.branch_id);
    }

    if (filters.warehouse_type) {
      query.where('warehouse_type', filters.warehouse_type);
    }

    if (filters.include_system === false) {
      query.where('is_system', false);
    }

    applyBranchScope(query, 'branch_id', filters.scope);

    if (!filters.scope.all_branches) {
      query.whereNotNull('branch_id');
    }

    const rows: unknown = await query
      .orderBy('warehouse_type', 'asc')
      .orderBy('code', 'asc');

    return rows as Warehouse[];
  }

  /*
   * A3 — stock left in the warehouse (any item).
   */
  async hasStock(id: string): Promise<boolean> {
    const row = await this.databaseService
      .getConnection()('inv_stock_movements')
      .withSchema('app')
      .select('item_id')
      .where({ warehouse_id: id })
      .groupBy('item_id')
      .havingRaw('SUM(qty_signed) <> 0')
      .first<{ item_id: string } | undefined>();

    return row !== undefined;
  }

  /*
   * Checklist item #1 — every item still on hand in the warehouse,
   * with its net balance (base unit), so it can be relocated before
   * the warehouse is archived.
   */
  async nonZeroBalances(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<{ item_id: string; qty: string }[]> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex('inv_stock_movements')
      .withSchema('app')
      .select('item_id')
      .sum({ qty: 'qty_signed' })
      .where({ warehouse_id: id })
      .groupBy('item_id')
      .havingRaw('SUM(qty_signed) <> 0');

    return rows as { item_id: string; qty: string }[];
  }

  async hasOpenTransfers(id: string): Promise<boolean> {
    const row = await this.databaseService
      .getConnection()('trf_transfers')
      .withSchema('app')
      .select('id')
      .where((builder) => {
        void builder
          .where('source_warehouse_id', id)
          .orWhere('destination_warehouse_id', id);
      })
      .whereIn('status', [
        'draft',
        'pending_approval',
        'approved',
        'in_transit',
      ])
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  async hasOpenCount(id: string): Promise<boolean> {
    const row = await this.databaseService
      .getConnection()('inv_stock_counts')
      .withSchema('app')
      .select('id')
      .where({ warehouse_id: id })
      .whereIn('status', ['open'])
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  /*
   * Hard delete: its shelves and its links go with it. Throws a
   * foreign key error (23503) when the warehouse or a shelf has history.
   */
  async deleteWithShelves(trx: Knex.Transaction, id: string): Promise<void> {
    await trx('warehouse_supply_links')
      .withSchema('app')
      .where({ source_warehouse_id: id })
      .orWhere({ target_warehouse_id: id })
      .del();

    await trx('whs_locations')
      .withSchema('app')
      .where({ warehouse_id: id })
      .del();

    await trx('warehouses').withSchema('app').where({ id }).del();
  }

  async archive(trx: Knex.Transaction, id: string): Promise<void> {
    const now = new Date();

    await trx('whs_locations')
      .withSchema('app')
      .where({ warehouse_id: id })
      .whereNull('archived_at')
      .update({ archived_at: now, is_active: false, updated_at: now });

    await trx('inv_item_default_locations')
      .withSchema('app')
      .where({ warehouse_id: id })
      .del();

    await trx('warehouses')
      .withSchema('app')
      .where({ id })
      .update({ archived_at: now, is_active: false, updated_at: now });
  }

  /*
   * Brings back an archived warehouse with the shelves archived with it.
   */
  async restore(
    trx: Knex.Transaction,
    id: string,
    archivedAt: Date,
  ): Promise<void> {
    const now = new Date();

    await trx('whs_locations')
      .withSchema('app')
      .where({ warehouse_id: id, archived_at: archivedAt })
      .update({ archived_at: null, is_active: true, updated_at: now });

    await trx('warehouses')
      .withSchema('app')
      .where({ id })
      .update({
        archived_at: null,
        is_active: trx.raw('frozen_at IS NULL'),
        updated_at: now,
      });
  }

  async create(
    data: CreateWarehouseRecord,
    trx?: Knex.Transaction,
  ): Promise<Warehouse> {
    const knex = trx ?? this.databaseService.getConnection();

    const [warehouse] = await knex<Warehouse>('warehouses')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return warehouse;
  }

  async update(
    id: string,
    data: UpdateWarehouseRecord,
  ): Promise<Warehouse | undefined> {
    const knex = this.databaseService.getConnection();

    const [warehouse] = await knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({ id })
      .update(data)
      .returning('*');

    return warehouse;
  }

  async freeze(
    id: string,
    reason: string,
    frozenBy: string | null = null,
  ): Promise<Warehouse | undefined> {
    const knex = this.databaseService.getConnection();

    const [warehouse] = await knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({ id })
      .update({
        status: 'frozen',
        is_active: false,
        frozen_at: new Date(),
        frozen_reason: reason,
        frozen_by: frozenBy,
        updated_at: new Date(),
      })
      .returning('*');

    return warehouse;
  }

  /*
   * FR-INV-007 — a full stock count froze this warehouse.
   */
  async hasOpenFullCount(id: string): Promise<boolean> {
    const row = await this.databaseService
      .getConnection()('inv_stock_counts')
      .withSchema('app')
      .select('id')
      .where({ warehouse_id: id, froze_warehouse: true })
      .whereIn('status', ['open', 'pending_approval'])
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  async unfreeze(id: string): Promise<Warehouse | undefined> {
    const knex = this.databaseService.getConnection();

    const [warehouse] = await knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({ id })
      .update({
        status: 'active',
        is_active: true,
        frozen_at: null,
        frozen_reason: null,
        frozen_by: null,
        updated_at: new Date(),
      })
      .returning('*');

    return warehouse;
  }
}

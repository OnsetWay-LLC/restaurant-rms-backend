import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CreateInventoryItemRecord,
  InventoryItem,
} from './inventory-items.types';

type InventoryItemTable = Knex.CompositeTableType<
  InventoryItem,
  CreateInventoryItemRecord
>;

@Injectable()
export class InventoryItemsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findAll(): Promise<InventoryItem[]> {
    const knex = this.databaseService.getConnection();

    return knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .select('*')
      .orderBy('name', 'asc');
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

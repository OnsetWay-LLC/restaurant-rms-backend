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

  async create(data: CreateInventoryItemRecord): Promise<InventoryItem> {
    const knex = this.databaseService.getConnection();

    const [item] = await knex<InventoryItemTable>('inv_items')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return item;
  }
}

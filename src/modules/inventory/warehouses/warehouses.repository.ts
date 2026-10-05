import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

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
      .count<{ count: string }[]>('* as count');

    return Number(result[0]?.count ?? 0);
  }

  findAll(restaurantProfileId: string): Promise<Warehouse[]> {
    const knex = this.databaseService.getConnection();

    return knex<Warehouse>('warehouses')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
      .orderBy('warehouse_type', 'asc')
      .orderBy('code', 'asc');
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
      .where({ warehouse_id: id, status: 'open', froze_warehouse: true })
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

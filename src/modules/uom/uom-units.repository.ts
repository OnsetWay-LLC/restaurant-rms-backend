import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  CreateUomUnitRecord,
  UomUnit,
  UomUnitListFilters,
  UpdateUomUnitRecord,
} from './uom-units.types';

type UomUnitTable = Knex.CompositeTableType<
  UomUnit,
  CreateUomUnitRecord,
  UpdateUomUnitRecord
>;

@Injectable()
export class UomUnitsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async findAll(filters: UomUnitListFilters): Promise<UomUnit[]> {
    const knex = this.databaseService.getConnection();

    const query = knex<UomUnitTable>('uom_units').withSchema('app').select('*');

    if (filters.category_id !== undefined) {
      query.where({
        category_id: filters.category_id,
      });
    }

    if (filters.is_active !== undefined) {
      query.where({
        is_active: filters.is_active,
      });
    }

    return query
      .orderBy('name', 'asc')
      .limit(filters.limit)
      .offset(filters.offset);
  }

  async count(
    filters: Pick<UomUnitListFilters, 'category_id' | 'is_active'>,
  ): Promise<number> {
    const knex = this.databaseService.getConnection();

    const query = knex<UomUnitTable>('uom_units').withSchema('app');

    if (filters.category_id !== undefined) {
      query.where({
        category_id: filters.category_id,
      });
    }

    if (filters.is_active !== undefined) {
      query.where({
        is_active: filters.is_active,
      });
    }

    const result = await query.count<{ count: string }[]>('* as count').first();

    return Number(result?.count ?? 0);
  }

  findById(id: string): Promise<UomUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomUnitTable>('uom_units')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findByCode(categoryId: string, code: string): Promise<UomUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomUnitTable>('uom_units')
      .withSchema('app')
      .where({
        category_id: categoryId,
      })
      .whereRaw('UPPER(code) = UPPER(?)', [code])
      .first();
  }

  async create(data: CreateUomUnitRecord): Promise<UomUnit> {
    const knex = this.databaseService.getConnection();

    const [unit] = await knex<UomUnitTable>('uom_units')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return unit;
  }

  async update(
    id: string,
    data: UpdateUomUnitRecord,
  ): Promise<UomUnit | undefined> {
    const knex = this.databaseService.getConnection();

    const [unit] = await knex<UomUnitTable>('uom_units')
      .withSchema('app')
      .where({ id })
      .update(data)
      .returning('*');

    return unit;
  }
}

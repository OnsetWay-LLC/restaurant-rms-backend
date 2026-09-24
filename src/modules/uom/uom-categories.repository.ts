import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import type {
  CreateUomCategoryRecord,
  UomCategory,
  UpdateUomCategoryRecord,
} from './uom-categories.types';

@Injectable()
export class UomCategoriesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findAll(): Promise<UomCategory[]> {
    const knex = this.databaseService.getConnection();

    return knex<UomCategory>('uom_categories')
      .withSchema('app')
      .orderBy('name', 'asc');
  }

  findById(id: string): Promise<UomCategory | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomCategory>('uom_categories')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findByCode(code: string): Promise<UomCategory | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomCategory>('uom_categories')
      .withSchema('app')
      .whereRaw('UPPER(code) = UPPER(?)', [code])
      .first();
  }

  findByName(name: string): Promise<UomCategory | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomCategory>('uom_categories')
      .withSchema('app')
      .whereRaw('LOWER(name) = LOWER(?)', [name])
      .first();
  }

  async create(data: CreateUomCategoryRecord): Promise<UomCategory> {
    const knex = this.databaseService.getConnection();

    const [category] = await knex<UomCategory>('uom_categories')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return category;
  }

  async update(
    id: string,
    data: UpdateUomCategoryRecord,
  ): Promise<UomCategory | undefined> {
    const knex = this.databaseService.getConnection();

    const [category] = await knex<UomCategory>('uom_categories')
      .withSchema('app')
      .where({ id })
      .update(data)
      .returning('*');

    return category;
  }
}

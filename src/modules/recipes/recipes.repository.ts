import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { RecipeSettings, RoleOption } from './recipes.types';

const S = 'app';

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

@Injectable()
export class RecipesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async getSettings(): Promise<RecipeSettings> {
    const row = await first<RecipeSettings>(
      this.knex.from(`${S}.rcp_settings`).select('*').where({ id: 1 }),
    );

    return row as RecipeSettings;
  }

  async updateSettings(data: Record<string, unknown>): Promise<void> {
    await this.knex('rcp_settings').withSchema(S).where({ id: 1 }).update(data);
  }

  listActiveRoles(): Promise<RoleOption[]> {
    return many(
      this.knex
        .from(`${S}.sec_roles`)
        .select('code', 'name')
        .where({ is_active: true })
        .orderBy('name'),
    );
  }
}

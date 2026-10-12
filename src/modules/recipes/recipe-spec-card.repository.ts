import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { SpecCardRow } from './recipe-spec-card.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

/*
 * RCP B-4b — spec cards (one per recipe version).
 */
@Injectable()
export class RecipeSpecCardRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async findCard(db: Db, versionId: string): Promise<SpecCardRow | undefined> {
    const row: unknown = await db
      .from(`${S}.rcp_spec_cards`)
      .select('*')
      .where({ version_id: versionId })
      .first();

    return row as SpecCardRow | undefined;
  }

  async upsertCard(
    db: Db,
    versionId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('rcp_spec_cards')
      .withSchema(S)
      .insert({ version_id: versionId, ...data, updated_at: db.fn.now() })
      .onConflict('version_id')
      .merge({ ...data, updated_at: db.fn.now() });
  }

  async unitCode(db: Db, id: string | null): Promise<string | null> {
    if (!id) return null;

    const row = (await db
      .from(`${S}.uom_units`)
      .select('code')
      .where({ id })
      .first()) as { code: string } | undefined;

    return row?.code ?? null;
  }
}

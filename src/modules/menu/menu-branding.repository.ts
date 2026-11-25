import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  BrandingImageSlot,
  BrandingRow,
  BrandingStatus,
} from './menu-branding.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

/*
 * Menu branding rows: at most one 'published' and one 'draft'.
 */
@Injectable()
export class MenuBrandingRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * Mutations run one at a time (PUT draft is "last request wins").
   */
  async lock(trx: Knex.Transaction): Promise<void> {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      'mnu_branding',
    ]);
  }

  async list(db?: Db): Promise<BrandingRow[]> {
    const conn = db ?? this.knex;
    const rows: unknown = await conn
      .from(`${S}.mnu_branding as b`)
      .leftJoin(`${S}.sec_users as u1`, 'u1.id', 'b.updated_by')
      .leftJoin(`${S}.sec_users as u2`, 'u2.id', 'b.published_by')
      .select(
        'b.id',
        'b.status',
        'b.version',
        'b.settings',
        'b.logo_path',
        'b.logo_dark_path',
        'b.cover_path',
        'b.updated_by',
        'u1.full_name as updated_by_name',
        'b.updated_at',
        'b.published_by',
        'u2.full_name as published_by_name',
        'b.published_at',
      );

    return rows as BrandingRow[];
  }

  async find(status: BrandingStatus, db?: Db): Promise<BrandingRow | null> {
    return (await this.list(db)).find((row) => row.status === status) ?? null;
  }

  async insertDraft(
    trx: Knex.Transaction,
    data: {
      version: number;
      settings: Record<string, unknown>;
      logo_path: string | null;
      logo_dark_path: string | null;
      cover_path: string | null;
      updated_by: string;
    },
  ): Promise<void> {
    await trx('mnu_branding')
      .withSchema(S)
      .insert({
        status: 'draft',
        version: data.version,
        settings: JSON.stringify(data.settings),
        logo_path: data.logo_path,
        logo_dark_path: data.logo_dark_path,
        cover_path: data.cover_path,
        updated_by: data.updated_by,
      });
  }

  async updateSettings(
    trx: Knex.Transaction,
    id: string,
    settings: Record<string, unknown>,
    userId: string,
  ): Promise<void> {
    await trx('mnu_branding')
      .withSchema(S)
      .where({ id })
      .update({
        settings: JSON.stringify(settings),
        updated_by: userId,
        updated_at: trx.fn.now(),
      });
  }

  async setImage(
    trx: Knex.Transaction,
    id: string,
    slot: BrandingImageSlot,
    path: string | null,
    userId: string,
  ): Promise<void> {
    await trx('mnu_branding')
      .withSchema(S)
      .where({ id })
      .update({
        [slot]: path,
        updated_by: userId,
        updated_at: trx.fn.now(),
      });
  }

  async deleteRow(trx: Knex.Transaction, id: string): Promise<void> {
    await trx('mnu_branding').withSchema(S).where({ id }).delete();
  }

  async markPublished(
    trx: Knex.Transaction,
    id: string,
    userId: string,
  ): Promise<void> {
    await trx('mnu_branding').withSchema(S).where({ id }).update({
      status: 'published',
      published_by: userId,
      published_at: trx.fn.now(),
    });
  }
}

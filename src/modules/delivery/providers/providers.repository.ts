import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type {
  ProviderBranch,
  ProviderRow,
  ProviderTerms,
} from './providers.types';

export interface ProviderFilters {
  is_active?: boolean;
  status: 'active' | 'archived' | 'all';
  branch_id?: string;
  search?: string;
  scope: DataScope;
  limit: number;
  offset: number;
}

const TERMS_COLUMNS = [
  'id',
  'provider_id',
  'settlement_cycle',
  'settlement_grace_days',
  'collection_mode',
  'commission_tax_treatment',
  'commission_tax_rate',
  'price_tolerance',
  'notes',
  'created_by',
  'created_at',
];

@Injectable()
export class ProvidersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  private filtered(filters: ProviderFilters): Knex.QueryBuilder {
    const query = this.knex.from(`${S}.dlv_providers as p`);

    if (filters.status === 'archived') void query.whereNotNull('p.archived_at');
    else if (filters.status !== 'all') void query.whereNull('p.archived_at');
    if (filters.is_active !== undefined)
      void query.where('p.is_active', filters.is_active);

    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, '\\$&')}%`;

      void query.where((builder) => {
        void builder.whereILike('p.name', term).orWhereILike('p.code', term);
      });
    }

    if (filters.branch_id || !filters.scope.all_branches) {
      const linked = this.knex
        .from(`${S}.dlv_provider_branches as pb`)
        .select(this.knex.raw('1'))
        .whereRaw('pb.provider_id = p.id');

      if (filters.branch_id)
        void linked.where('pb.branch_id', filters.branch_id);
      applyBranchScope(linked, 'pb.branch_id', filters.scope);
      void query.whereExists(linked);
    }

    return query;
  }

  list(filters: ProviderFilters): Promise<ProviderRow[]> {
    return many(
      this.filtered(filters)
        .select('p.*')
        .orderBy('p.name')
        .limit(filters.limit)
        .offset(filters.offset),
    );
  }

  async count(filters: ProviderFilters): Promise<number> {
    const row = await first<{ n: number }>(
      this.filtered(filters).select(this.knex.raw('count(*)::int AS n')),
    );

    return row?.n ?? 0;
  }

  findById(db: Db, id: string): Promise<ProviderRow | undefined> {
    return first(db.from(`${S}.dlv_providers`).select('*').where({ id }));
  }

  async insert(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_providers')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async update(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_providers')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  branchesOf(
    ids: string[],
  ): Promise<(ProviderBranch & { provider_id: string })[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.dlv_provider_branches as pb`)
        .join(`${S}.branches as b`, 'b.id', 'pb.branch_id')
        .select(
          'pb.provider_id',
          'pb.branch_id',
          'b.name as branch_name',
          'b.currency_code',
          'pb.external_store_id',
          'pb.is_active',
        )
        .whereIn('pb.provider_id', ids)
        .orderBy('b.name'),
    );
  }

  async replaceBranches(
    db: Db,
    id: string,
    rows: {
      branch_id: string;
      external_store_id: string | null;
      is_active: boolean;
    }[],
  ): Promise<void> {
    await db('dlv_provider_branches')
      .withSchema(S)
      .where({ provider_id: id })
      .delete();

    if (rows.length > 0) {
      await db('dlv_provider_branches')
        .withSchema(S)
        .insert(rows.map((row) => ({ ...row, provider_id: id })));
    }
  }

  private termsQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.dlv_provider_terms`)
      .select(
        ...TERMS_COLUMNS,
        db.raw(`to_char(effective_from, 'YYYY-MM-DD') AS effective_from`),
        db.raw(`to_char(effective_to, 'YYYY-MM-DD') AS effective_to`),
      );
  }

  listTerms(db: Db, providerId: string): Promise<ProviderTerms[]> {
    return many(
      this.termsQuery(db)
        .where({ provider_id: providerId })
        .orderBy('effective_from', 'desc'),
    );
  }

  /*
   * The terms in force on a date, per provider.
   */
  termsOn(ids: string[], date: string): Promise<ProviderTerms[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.termsQuery(this.knex)
        .whereIn('provider_id', ids)
        .where('effective_from', '<=', date)
        .where((builder) => {
          void builder
            .whereNull('effective_to')
            .orWhere('effective_to', '>=', date);
        }),
    );
  }

  async insertTerms(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_provider_terms')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async updateTerms(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_provider_terms').withSchema(S).where({ id }).update(data);
  }

  async deleteTerms(db: Db, id: string): Promise<void> {
    await db('dlv_provider_terms').withSchema(S).where({ id }).delete();
  }

  /*
   * Setup that would be lost with a hard delete.
   */
  async hasSetup(db: Db, id: string): Promise<boolean> {
    for (const table of [
      'dlv_commission_rules',
      'dlv_fee_policies',
      'dlv_price_lists',
      'dlv_menu_mappings',
      'dlv_provider_catalog',
    ]) {
      const row = await first<{ id: string }>(
        db.from(`${S}.${table}`).select('id').where({ provider_id: id }),
      );

      if (row) return true;
    }

    return false;
  }

  async lockProvider(trx: Knex.Transaction, id: string): Promise<void> {
    await trx.from(`${S}.dlv_providers`).select('id').where({ id }).forUpdate();
  }

  async delete(db: Db, id: string): Promise<void> {
    await db('dlv_providers').withSchema(S).where({ id }).delete();
  }

  account(id: string): Promise<
    | {
        id: string;
        account_type: string;
        is_postable: boolean;
        is_active: boolean;
      }
    | undefined
  > {
    return first(
      this.knex
        .from(`${S}.acc_accounts`)
        .select('id', 'account_type', 'is_postable', 'is_active')
        .where({ id }),
    );
  }
}

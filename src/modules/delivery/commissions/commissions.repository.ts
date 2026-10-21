import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type { CommissionRule, FeePolicy } from './commissions.types';

const DATES = (db: Db): Knex.Raw[] => [
  db.raw(`to_char(effective_from, 'YYYY-MM-DD') AS effective_from`),
  db.raw(`to_char(effective_to, 'YYYY-MM-DD') AS effective_to`),
];

@Injectable()
export class CommissionsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ rules ----------------------------- */

  private rulesQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.dlv_commission_rules`)
      .select(
        'id',
        'provider_id',
        'name',
        'scope_type',
        'scope_id',
        'scope_value',
        'calc_type',
        'rate_percent',
        'fixed_amount',
        'tiers',
        'commission_base',
        'cap_amount',
        'priority',
        'is_active',
        'notes',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
        ...DATES(db),
      );
  }

  listRules(
    db: Db,
    providerId: string,
    filters: {
      scope_type?: string;
      as_of?: string;
      include_inactive?: boolean;
    },
  ): Promise<CommissionRule[]> {
    const query = this.rulesQuery(db)
      .where({ provider_id: providerId })
      .orderBy([
        { column: 'scope_type' },
        { column: 'priority', order: 'desc' },
        { column: 'effective_from', order: 'desc' },
      ]);

    if (filters.scope_type) void query.where('scope_type', filters.scope_type);
    if (!filters.include_inactive) void query.where('is_active', true);
    if (filters.as_of) {
      void query
        .where('effective_from', '<=', filters.as_of)
        .where((builder) => {
          void builder
            .whereNull('effective_to')
            .orWhere('effective_to', '>=', filters.as_of as string);
        });
    }

    return many(query);
  }

  findRule(db: Db, id: string): Promise<CommissionRule | undefined> {
    return first(this.rulesQuery(db).where({ id }));
  }

  async insertRule(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_commission_rules')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async updateRule(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_commission_rules')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async deleteRule(db: Db, id: string): Promise<void> {
    await db('dlv_commission_rules').withSchema(S).where({ id }).delete();
  }

  /* ------------------------------ fee policies ---------------------- */

  private policiesQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.dlv_fee_policies`)
      .select(
        'id',
        'provider_id',
        'fee_type',
        'bearer',
        'restaurant_share_percent',
        'campaign_code',
        'campaign_name',
        'is_active',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
        ...DATES(db),
      );
  }

  listPolicies(
    db: Db,
    providerId: string,
    filters: { as_of?: string; include_inactive?: boolean },
  ): Promise<FeePolicy[]> {
    const query = this.policiesQuery(db)
      .where({ provider_id: providerId })
      .orderBy([
        { column: 'fee_type' },
        { column: 'campaign_code', order: 'asc', nulls: 'first' },
        { column: 'effective_from', order: 'desc' },
      ]);

    if (!filters.include_inactive) void query.where('is_active', true);
    if (filters.as_of) {
      void query
        .where('effective_from', '<=', filters.as_of)
        .where((builder) => {
          void builder
            .whereNull('effective_to')
            .orWhere('effective_to', '>=', filters.as_of as string);
        });
    }

    return many(query);
  }

  findPolicy(db: Db, id: string): Promise<FeePolicy | undefined> {
    return first(this.policiesQuery(db).where({ id }));
  }

  async insertPolicy(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_fee_policies')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async updatePolicy(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_fee_policies')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async deletePolicy(db: Db, id: string): Promise<void> {
    await db('dlv_fee_policies').withSchema(S).where({ id }).delete();
  }

  /* ------------------------------ lookups --------------------------- */

  async lockProvider(trx: Knex.Transaction, id: string): Promise<void> {
    await trx.from(`${S}.dlv_providers`).select('id').where({ id }).forUpdate();
  }

  provider(
    id: string,
  ): Promise<{ id: string; archived_at: Date | null } | undefined> {
    return first(
      this.knex
        .from(`${S}.dlv_providers`)
        .select('id', 'archived_at')
        .where({ id }),
    );
  }

  names(
    table: 'branches' | 'mnu_categories' | 'mnu_items',
    ids: string[],
  ): Promise<{ id: string; name: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex.from(`${S}.${table}`).select('id', 'name').whereIn('id', ids),
    );
  }

  items(ids: string[]): Promise<{ id: string; category_id: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_items`)
        .select('id', 'category_id')
        .whereIn('id', ids),
    );
  }

  categories(): Promise<{ id: string; parent_category_id: string | null }[]> {
    return many(
      this.knex.from(`${S}.mnu_categories`).select('id', 'parent_category_id'),
    );
  }

  async currency(branchId: string | null): Promise<string> {
    const row = branchId
      ? await first<{ currency_code: string }>(
          this.knex
            .from(`${S}.branches`)
            .select('currency_code')
            .where({ id: branchId }),
        )
      : await first<{ currency_code: string }>(
          this.knex.from(`${S}.restaurant_profile`).select('currency_code'),
        );

    return (row?.currency_code ?? 'JOD').toUpperCase();
  }
}

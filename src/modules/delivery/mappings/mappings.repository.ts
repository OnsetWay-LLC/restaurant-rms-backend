import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type { CatalogEntry, MappingKind, MenuMapping } from './mappings.types';

export interface MenuTarget {
  id: string;
  name: string;
  names: Record<string, string> | null;
  status: string;
  archived_at: Date | null;
}

export interface MappingItemRow {
  mapping_id: string;
  menu_item_id: string | null;
  combo_id: string | null;
  quantity: string;
  sort_order: number;
}

/* catalog / mappings without a branch apply to every branch */
function branchFilter(
  builder: Knex.QueryBuilder,
  column: string,
  branchId: string | null,
): void {
  void builder.where((inner) => {
    void inner.whereNull(column);
    if (branchId) void inner.orWhere(column, branchId);
  });
}

@Injectable()
export class MappingsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ catalog --------------------------- */

  catalog(
    db: Db,
    providerId: string,
    filters: {
      branch_id?: string | null;
      exact_branch?: boolean;
      kind?: MappingKind;
      search?: string;
    },
  ): Promise<CatalogEntry[]> {
    const query = db
      .from(`${S}.dlv_provider_catalog`)
      .select('*')
      .where({ provider_id: providerId })
      .orderBy([{ column: 'kind' }, { column: 'name' }]);

    if (filters.exact_branch) {
      if (filters.branch_id) void query.where('branch_id', filters.branch_id);
      else void query.whereNull('branch_id');
    } else if (filters.branch_id !== undefined) {
      branchFilter(query, 'branch_id', filters.branch_id);
    }
    if (filters.kind) void query.where('kind', filters.kind);
    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;

      void query.where((builder) => {
        void builder.whereILike('name', term).orWhereILike('code', term);
      });
    }

    return many(query);
  }

  async insertCatalog(
    trx: Knex.Transaction,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    for (let index = 0; index < rows.length; index += 500) {
      await trx('dlv_provider_catalog')
        .withSchema(S)
        .insert(rows.slice(index, index + 500));
    }
  }

  async updateCatalog(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('dlv_provider_catalog').withSchema(S).where({ id }).update(data);
  }

  async deleteCatalog(trx: Knex.Transaction, ids: string[]): Promise<void> {
    if (ids.length === 0) return;

    await trx('dlv_provider_catalog').withSchema(S).whereIn('id', ids).delete();
  }

  /* ------------------------------ mappings -------------------------- */

  mappings(
    db: Db,
    providerId: string,
    filters: {
      branch_id?: string | null;
      exact_branch?: boolean;
      kind?: MappingKind;
      status?: 'active' | 'void' | 'all';
      search?: string;
      ids?: string[];
    },
  ): Promise<MenuMapping[]> {
    const query = db
      .from(`${S}.dlv_menu_mappings`)
      .select(
        'id',
        'provider_id',
        'branch_id',
        'kind',
        'provider_code',
        'provider_name',
        'modifier_option_id',
        'mapping_type',
        'match_source',
        'similarity_score',
        'status',
        'voided_at',
        'voided_by',
        'created_by',
        'created_at',
      )
      .where({ provider_id: providerId })
      .orderBy([
        { column: 'kind' },
        { column: 'provider_code' },
        { column: 'created_at', order: 'desc' },
      ]);
    const status = filters.status ?? 'active';

    if (filters.ids) void query.whereIn('id', filters.ids);
    if (filters.exact_branch) {
      if (filters.branch_id) void query.where('branch_id', filters.branch_id);
      else void query.whereNull('branch_id');
    } else if (filters.branch_id !== undefined) {
      branchFilter(query, 'branch_id', filters.branch_id);
    }
    if (filters.kind) void query.where('kind', filters.kind);
    if (status !== 'all') void query.where('status', status);
    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;

      void query.where((builder) => {
        void builder
          .whereILike('provider_code', term)
          .orWhereILike('provider_name', term);
      });
    }

    return many(query);
  }

  findMapping(db: Db, id: string): Promise<MenuMapping | undefined> {
    return first(db.from(`${S}.dlv_menu_mappings`).select('*').where({ id }));
  }

  mappingItems(mappingIds: string[]): Promise<MappingItemRow[]> {
    if (mappingIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.dlv_menu_mapping_items`)
        .select(
          'mapping_id',
          'menu_item_id',
          'combo_id',
          'quantity',
          'sort_order',
        )
        .whereIn('mapping_id', mappingIds)
        .orderBy([{ column: 'mapping_id' }, { column: 'sort_order' }]),
    );
  }

  async insertMapping(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
    items: Record<string, unknown>[],
  ): Promise<string> {
    const [row] = await trx('dlv_menu_mappings')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    if (items.length > 0) {
      await trx('dlv_menu_mapping_items')
        .withSchema(S)
        .insert(items.map((item) => ({ ...item, mapping_id: row.id })));
    }

    return row.id;
  }

  async voidMapping(db: Db, id: string, actorUserId: string): Promise<void> {
    await db('dlv_menu_mappings').withSchema(S).where({ id }).update({
      status: 'void',
      voided_at: db.fn.now(),
      voided_by: actorUserId,
      updated_by: actorUserId,
      updated_at: db.fn.now(),
    });
  }

  /* ------------------------------ menu ------------------------------ */

  targets(
    table: 'mnu_items' | 'mnu_combos' | 'mnu_modifier_options',
    ids?: string[],
  ): Promise<MenuTarget[]> {
    const query = this.knex
      .from(`${S}.${table}`)
      .select(
        'id',
        'name',
        'names',
        'status',
        table === 'mnu_modifier_options'
          ? this.knex.raw('NULL::timestamptz AS archived_at')
          : 'archived_at',
      );

    if (ids) {
      if (ids.length === 0) return Promise.resolve([]);
      void query.whereIn('id', ids);
    }

    return many(query);
  }

  /* active items / combos sold in the branch (or shared ones) */
  sellable(
    table: 'mnu_items' | 'mnu_combos',
    branchId: string | null,
  ): Promise<MenuTarget[]> {
    const query = this.knex
      .from(`${S}.${table}`)
      .select('id', 'name', 'names', 'status', 'archived_at')
      .where('status', 'active')
      .whereNull('archived_at');

    branchFilter(query, 'branch_id', branchId);

    return many(query);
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

  async providerHasBranch(
    providerId: string,
    branchId: string,
  ): Promise<boolean> {
    const row = await first<{ provider_id: string }>(
      this.knex
        .from(`${S}.dlv_provider_branches`)
        .select('provider_id')
        .where({ provider_id: providerId, branch_id: branchId }),
    );

    return Boolean(row);
  }

  async lockProvider(trx: Knex.Transaction, id: string): Promise<void> {
    await trx.from(`${S}.dlv_providers`).select('id').where({ id }).forUpdate();
  }
}

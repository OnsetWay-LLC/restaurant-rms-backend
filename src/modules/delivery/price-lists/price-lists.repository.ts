import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type {
  PriceList,
  PriceListItemRow,
  PriceListItemView,
  PriceListKind,
  PriceListStatus,
} from './price-lists.types';

/*
 * A line whose item / combo / option is no longer sold in the list's
 * scope (FR-DLV-012 "orphaned").
 */
const ORPHANED = `CASE
  WHEN l.menu_item_id IS NOT NULL THEN
    i.status <> 'active' OR i.archived_at IS NOT NULL OR i.is_open_price
    OR (i.branch_id IS NOT NULL AND i.branch_id IS DISTINCT FROM pl.branch_id)
  WHEN l.combo_id IS NOT NULL THEN
    c.status <> 'active' OR c.archived_at IS NOT NULL
    OR (c.branch_id IS NOT NULL AND c.branch_id IS DISTINCT FROM pl.branch_id)
  ELSE o.status <> 'active' OR g.status <> 'active'
END`;

/*
 * Platform price below the restaurant price. A negative option delta
 * grows with a percent markup (-0.25 → -0.30): not a warning.
 */
const BELOW_BASE = 'l.price < l.base_price AND l.base_price >= 0';
export interface SellableRow {
  id: string;
  name: string;
  base_price: string;
  is_open_price: boolean;
  min_amount: string | null;
  max_amount: string | null;
}

export interface OptionRow {
  id: string;
  name: string;
  price_delta: string;
}

@Injectable()
export class PriceListsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  private listQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.dlv_price_lists`)
      .select(
        'id',
        'provider_id',
        'branch_id',
        'name',
        'markup_mode',
        'markup_percent',
        'markup_amount',
        'rounding_step',
        'currency_code',
        'status',
        'version_no',
        db.raw(`to_char(effective_from, 'YYYY-MM-DD') AS effective_from`),
        'generated_at',
        'published_at',
        'published_by',
        'archived_at',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      );
  }

  /*
   * Branch users see the lists of their branches and the head-office
   * lists (which apply to their branches too).
   */
  list(
    providerId: string,
    filters: { branch_id?: string; status?: PriceListStatus; scope: DataScope },
  ): Promise<PriceList[]> {
    const query = this.listQuery(this.knex)
      .where({ provider_id: providerId })
      .orderBy([
        { column: 'branch_id', order: 'asc', nulls: 'first' },
        { column: 'version_no', order: 'desc' },
      ]);
    const scope = filters.scope;

    if (filters.branch_id) void query.where('branch_id', filters.branch_id);
    if (filters.status) void query.where('status', filters.status);
    if (!scope.all_branches) {
      void query.where((builder) => {
        void builder
          .whereNull('branch_id')
          .orWhereIn('branch_id', scope.branch_ids);
      });
    } else if (scope.excluded_branch_ids.length > 0) {
      void query.where((builder) => {
        void builder
          .whereNull('branch_id')
          .orWhereNotIn('branch_id', scope.excluded_branch_ids);
      });
    }

    return many(query);
  }

  find(db: Db, id: string): Promise<PriceList | undefined> {
    return first(this.listQuery(db).where({ id }));
  }

  async lock(trx: Knex.Transaction, id: string): Promise<void> {
    await trx
      .from(`${S}.dlv_price_lists`)
      .select('id')
      .where({ id })
      .forUpdate();
  }

  async counts(
    ids: string[],
  ): Promise<
    Map<
      string,
      { items: number; combos: number; modifiers: number; overrides: number }
    >
  > {
    const result = new Map<
      string,
      { items: number; combos: number; modifiers: number; overrides: number }
    >();

    if (ids.length === 0) return result;

    const rows = await many<{
      price_list_id: string;
      items: string;
      combos: string;
      modifiers: string;
      overrides: string;
    }>(
      this.knex
        .from(`${S}.dlv_price_list_items`)
        .select(
          'price_list_id',
          this.knex.raw('count(menu_item_id) AS items'),
          this.knex.raw('count(combo_id) AS combos'),
          this.knex.raw('count(modifier_option_id) AS modifiers'),
          this.knex.raw('count(*) FILTER (WHERE is_override) AS overrides'),
        )
        .whereIn('price_list_id', ids)
        .groupBy('price_list_id'),
    );

    for (const row of rows) {
      result.set(row.price_list_id, {
        items: Number(row.items),
        combos: Number(row.combos),
        modifiers: Number(row.modifiers),
        overrides: Number(row.overrides),
      });
    }

    return result;
  }

  async nextVersion(
    db: Db,
    providerId: string,
    branchId: string | null,
  ): Promise<number> {
    const row = await first<{ max: number | null }>(
      db
        .from(`${S}.dlv_price_lists`)
        .max('version_no as max')
        .where({ provider_id: providerId })
        .where((builder) => {
          if (branchId) void builder.where('branch_id', branchId);
          else void builder.whereNull('branch_id');
        }),
    );

    return (row?.max ?? 0) + 1;
  }

  findOther(
    db: Db,
    providerId: string,
    branchId: string | null,
    status: PriceListStatus,
  ): Promise<PriceList | undefined> {
    return first(
      this.listQuery(db)
        .where({ provider_id: providerId, status })
        .where((builder) => {
          if (branchId) void builder.where('branch_id', branchId);
          else void builder.whereNull('branch_id');
        }),
    );
  }

  async insert(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_price_lists')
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
    await db('dlv_price_lists')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async remove(db: Db, id: string): Promise<void> {
    await db('dlv_price_lists').withSchema(S).where({ id }).delete();
  }

  /* ------------------------------ lines ----------------------------- */

  rows(db: Db, listId: string): Promise<PriceListItemRow[]> {
    return many(
      db
        .from(`${S}.dlv_price_list_items`)
        .select(
          'id',
          'price_list_id',
          'menu_item_id',
          'combo_id',
          'modifier_option_id',
          'base_price',
          'price',
          'is_override',
        )
        .where({ price_list_id: listId }),
    );
  }

  findRow(
    db: Db,
    listId: string,
    rowId: string,
  ): Promise<PriceListItemRow | undefined> {
    return first(
      db
        .from(`${S}.dlv_price_list_items`)
        .select(
          'id',
          'price_list_id',
          'menu_item_id',
          'combo_id',
          'modifier_option_id',
          'base_price',
          'price',
          'is_override',
        )
        .where({ price_list_id: listId, id: rowId }),
    );
  }

  async replaceRows(
    trx: Knex.Transaction,
    listId: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    await trx('dlv_price_list_items')
      .withSchema(S)
      .where({ price_list_id: listId })
      .delete();

    for (let index = 0; index < rows.length; index += 500) {
      await trx('dlv_price_list_items')
        .withSchema(S)
        .insert(rows.slice(index, index + 500));
    }
  }

  async deleteRow(db: Db, rowId: string): Promise<void> {
    await db('dlv_price_list_items')
      .withSchema(S)
      .where({ id: rowId })
      .delete();
  }

  async updateRow(
    db: Db,
    rowId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_price_list_items')
      .withSchema(S)
      .where({ id: rowId })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async pageRows(
    listId: string,
    filters: {
      id?: string;
      kind?: PriceListKind;
      overridden?: boolean;
      orphaned?: boolean;
      below_base?: boolean;
      search?: string;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: PriceListItemView[]; total: number }> {
    const base = this.knex
      .from(`${S}.dlv_price_list_items as l`)
      .leftJoin(`${S}.mnu_items as i`, 'i.id', 'l.menu_item_id')
      .leftJoin(`${S}.mnu_combos as c`, 'c.id', 'l.combo_id')
      .leftJoin(
        `${S}.mnu_modifier_options as o`,
        'o.id',
        'l.modifier_option_id',
      )
      .leftJoin(`${S}.mnu_modifier_groups as g`, 'g.id', 'o.modifier_group_id')
      .join(`${S}.dlv_price_lists as pl`, 'pl.id', 'l.price_list_id')
      .where('l.price_list_id', listId);

    if (filters.id) void base.where('l.id', filters.id);
    if (filters.orphaned !== undefined)
      void base.whereRaw(`(${ORPHANED}) = ?`, [filters.orphaned]);
    if (filters.below_base !== undefined)
      void base.whereRaw(`(${BELOW_BASE}) = ?`, [filters.below_base]);
    if (filters.kind === 'item') void base.whereNotNull('l.menu_item_id');
    if (filters.kind === 'combo') void base.whereNotNull('l.combo_id');
    if (filters.kind === 'modifier')
      void base.whereNotNull('l.modifier_option_id');
    if (filters.overridden !== undefined)
      void base.where('l.is_override', filters.overridden);
    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;

      void base.where((builder) => {
        void builder
          .whereILike('i.name', term)
          .orWhereILike('c.name', term)
          .orWhereILike('o.name', term)
          .orWhereRaw('COALESCE(i.names, c.names, o.names)::text ILIKE ?', [
            term,
          ]);
      });
    }

    const countRow = await first<{ total: string }>(
      base.clone().count('* as total'),
    );
    const items = await many<PriceListItemView>(
      base
        .clone()
        .select(
          'l.id',
          'l.price_list_id',
          'l.menu_item_id',
          'l.combo_id',
          'l.modifier_option_id',
          'l.base_price',
          'l.price',
          'l.is_override',
          this.knex.raw(
            `CASE WHEN l.menu_item_id IS NOT NULL THEN 'item'
                  WHEN l.combo_id IS NOT NULL THEN 'combo'
                  ELSE 'modifier' END AS kind`,
          ),
          this.knex.raw('COALESCE(i.name, c.name, o.name) AS name'),
          this.knex.raw('COALESCE(i.names, c.names, o.names) AS names'),
          'g.name as group_name',
          this.knex.raw(`(${ORPHANED}) AS is_orphaned`),
          this.knex.raw(`(${BELOW_BASE}) AS below_base`),
        )
        .orderByRaw(
          `CASE WHEN l.menu_item_id IS NOT NULL THEN 0
                WHEN l.combo_id IS NOT NULL THEN 1 ELSE 2 END,
           COALESCE(g.name, ''), COALESCE(i.name, c.name, o.name)`,
        )
        .limit(filters.limit)
        .offset(filters.offset),
    );

    return { items, total: Number(countRow?.total ?? 0) };
  }

  /* ------------------------------ menu ------------------------------ */

  /*
   * Active items / combos. Head-office list: shared ones only; branch
   * list: shared + the branch's own.
   */
  sellable(
    table: 'mnu_items' | 'mnu_combos',
    branchId: string | null,
  ): Promise<SellableRow[]> {
    const query = this.knex
      .from(`${S}.${table}`)
      .where('status', 'active')
      .whereNull('archived_at')
      .where((builder) => {
        void builder.whereNull('branch_id');
        if (branchId) void builder.orWhere('branch_id', branchId);
      })
      .orderBy([{ column: 'sort_order' }, { column: 'name' }]);

    if (table === 'mnu_items') {
      void query.select(
        'id',
        'name',
        'base_price',
        'is_open_price',
        'min_amount',
        'max_amount',
      );
    } else {
      void query.select(
        'id',
        'name',
        'base_price',
        this.knex.raw('false AS is_open_price'),
        this.knex.raw('NULL::numeric AS min_amount'),
        this.knex.raw('NULL::numeric AS max_amount'),
      );
    }

    return many(query);
  }

  /*
   * Active options of active groups linked to the items; a branch list
   * leaves out options switched off in the branch.
   */
  options(itemIds: string[], branchId: string | null): Promise<OptionRow[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const query = this.knex
      .from(`${S}.mnu_modifier_options as o`)
      .join(`${S}.mnu_modifier_groups as g`, 'g.id', 'o.modifier_group_id')
      .distinct('o.id', 'o.name', 'o.price_delta')
      .where('o.status', 'active')
      .where('g.status', 'active')
      .whereExists((builder) => {
        void builder
          .select(this.knex.raw('1'))
          .from(`${S}.mnu_item_modifier_groups as img`)
          .whereRaw('img.modifier_group_id = g.id')
          .whereIn('img.item_id', itemIds);
      });

    if (branchId) {
      void query.whereNotExists((builder) => {
        void builder
          .select(this.knex.raw('1'))
          .from(`${S}.mnu_modifier_option_branch_overrides as ov`)
          .whereRaw('ov.modifier_option_id = o.id')
          .where('ov.branch_id', branchId)
          .where((inner) => {
            void inner
              .whereNull('ov.expires_at')
              .orWhere('ov.expires_at', '>', this.knex.fn.now());
          });
      });
    }

    return many(query);
  }

  provider(
    id: string,
  ): Promise<
    { id: string; name: string; archived_at: Date | null } | undefined
  > {
    return first(
      this.knex
        .from(`${S}.dlv_providers`)
        .select('id', 'name', 'archived_at')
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

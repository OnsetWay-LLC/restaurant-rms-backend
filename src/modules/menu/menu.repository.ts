import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import {
  publicUploadsBaseUrl,
  publicUrl,
} from '../../common/uploads/public-uploads';
import { DatabaseService } from '../../database/database.service';

import type {
  ItemBarcode,
  ItemImage,
  ItemImageRow,
  ItemModifierLink,
  ItemStatus,
  MenuCategory,
  MenuItem,
  MenuItemView,
  ModifierGroup,
  ModifierOption,
  OptionBranchOverride,
} from './menu.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

/*
 * Full public link of the item image (null without one).
 */
export function imageUrlColumn(knex: Knex, alias = 'i'): Knex.Raw {
  return knex.raw(
    `CASE WHEN ${alias}.image_path IS NULL THEN NULL ELSE ?::text || ${alias}.image_path END AS image_url`,
    [publicUploadsBaseUrl()],
  );
}

/* E11: the public shape of an image (links for the variants, never the original path) */
export function imageView(row: ItemImageRow): ItemImage {
  const variants: Record<
    string,
    { url: string; width: number; height: number }
  > = {};

  for (const [name, v] of Object.entries(row.variants_raw ?? {})) {
    variants[name] = {
      url: publicUrl(v.path) ?? '',
      width: v.width,
      height: v.height,
    };
  }

  const {
    original_path: originalPath,
    original_mime: _originalMime,
    variants_raw: variantsRaw,
    ...rest
  } = row;

  void _originalMime;
  void variantsRaw;

  return {
    ...rest,
    has_original: originalPath !== null && originalPath !== undefined,
    original_url: originalPath
      ? `/api/v1/menu/items/${row.item_id}/images/${row.id}/original`
      : null,
    edit: row.edit ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    variants: row.variants_raw ? variants : null,
  };
}

const ITEM_VIEW_COLUMNS = [
  'i.id',
  'i.branch_id',
  'i.category_id',
  'c.name as category_name',
  'c.names as category_names',
  'i.name',
  'i.names',
  'i.description',
  'i.descriptions',
  'i.sku',
  'i.calories',
  'i.allergens',
  'i.base_price',
  'i.is_open_price',
  'i.min_amount',
  'i.max_amount',
  'i.default_tax_group_code',
  'i.status',
  'i.sort_order',
  'i.is_featured',
  'i.badge_label',
  'i.badge_labels',
  'i.channels',
  'i.builder',
  'i.builder_cover',
  'i.archived_at',
  'i.created_by',
  'i.updated_by',
  'i.created_at',
  'i.updated_at',
];

@Injectable()
export class MenuRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async branchExists(id: string): Promise<boolean> {
    return (
      (await first(
        this.knex.from(`${S}.branches`).select('id').where({ id }),
      )) !== undefined
    );
  }

  /* ------------------------------ categories ---------------------- */

  listCategories(
    includeInactive: boolean,
  ): Promise<(MenuCategory & { item_count: number })[]> {
    const query = this.knex
      .from(`${S}.mnu_categories as c`)
      .select(
        'c.*',
        this.knex.raw(
          `(SELECT count(*)::int FROM ${S}.mnu_items i WHERE i.category_id = c.id AND i.status <> 'archived') AS item_count`,
        ),
        this.knex.raw('(c.image_path IS NOT NULL) AS has_image'),
        imageUrlColumn(this.knex, 'c'),
      )
      .orderBy([{ column: 'c.sort_order' }, { column: 'c.created_at' }]);

    if (!includeInactive) void query.where('c.status', 'active');

    return many(query);
  }

  findCategory(db: Db, id: string): Promise<MenuCategory | undefined> {
    return first(
      db
        .from(`${S}.mnu_categories as c`)
        .select(
          'c.*',
          db.raw('(c.image_path IS NOT NULL) AS has_image'),
          imageUrlColumn(this.knex, 'c'),
        )
        .where('c.id', id),
    );
  }

  async insertCategory(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('mnu_categories')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateCategory(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_categories')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async countCategoryChildren(
    id: string,
  ): Promise<{ children: number; items: number; active_items: number }> {
    const row = await first<{
      children: number;
      items: number;
      active_items: number;
    }>(
      this.knex.select(
        this.knex.raw(
          `(SELECT count(*)::int FROM ${S}.mnu_categories WHERE parent_category_id = ?) AS children`,
          [id],
        ),
        this.knex.raw(
          `(SELECT count(*)::int FROM ${S}.mnu_items WHERE category_id = ?) AS items`,
          [id],
        ),
        this.knex.raw(
          `(SELECT count(*)::int FROM ${S}.mnu_items WHERE category_id = ? AND status = 'active') AS active_items`,
          [id],
        ),
      ),
    );

    return row ?? { children: 0, items: 0, active_items: 0 };
  }

  async deleteCategory(id: string): Promise<void> {
    await this.knex('mnu_categories').withSchema(S).where({ id }).delete();
  }

  /* ------------------------------ items --------------------------- */

  findItem(db: Db, id: string): Promise<MenuItem | undefined> {
    return first(db.from(`${S}.mnu_items`).select('*').where({ id }));
  }

  /* ------------------------------ 2.2 gallery --------------------- */

  /* A5: the gallery links of many items at once (primary first, then sort_order, then created_at) */
  async listImageUrlsForItems(
    itemIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();

    if (itemIds.length === 0) return result;

    const rows = await this.knex
      .from(`${S}.mnu_item_images as g`)
      .whereIn('g.item_id', itemIds)
      .orderBy([
        { column: 'g.is_primary', order: 'desc' },
        { column: 'g.sort_order' },
        { column: 'g.created_at' },
      ])
      .select<{ item_id: string; image_path: string | null }[]>(
        'g.item_id',
        'g.image_path',
      );

    for (const row of rows) {
      const url = publicUrl(row.image_path);

      if (!url) continue;

      const list = result.get(row.item_id) ?? [];

      list.push(url);
      result.set(row.item_id, list);
    }

    return result;
  }

  async listImages(itemId: string, db?: Db): Promise<ItemImage[]> {
    return (await this.listImageRows(itemId, db)).map(imageView);
  }

  listImageRows(itemId: string, db?: Db): Promise<ItemImageRow[]> {
    const conn = db ?? this.knex;

    return many(
      conn
        .from(`${S}.mnu_item_images as g`)
        .select(
          'g.id',
          'g.item_id',
          'g.image_path',
          'g.image_mime',
          imageUrlColumn(this.knex, 'g'),
          'g.sort_order',
          'g.is_primary',
          'g.created_at',
          'g.original_path',
          'g.original_mime',
          'g.edit',
          'g.width',
          'g.height',
          'g.variants as variants_raw',
        )
        .where('g.item_id', itemId)
        .orderBy([
          { column: 'g.is_primary', order: 'desc' },
          { column: 'g.sort_order' },
          { column: 'g.created_at' },
        ]),
    );
  }

  async insertImage(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('mnu_item_images').withSchema(S).insert(data);
  }

  async updateImage(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_item_images').withSchema(S).where({ id }).update(data);
  }

  async deleteImage(db: Db, id: string): Promise<void> {
    await db('mnu_item_images').withSchema(S).where({ id }).delete();
  }

  async clearPrimaryImage(db: Db, itemId: string): Promise<void> {
    await db('mnu_item_images')
      .withSchema(S)
      .where({ item_id: itemId, is_primary: true })
      .update({ is_primary: false });
  }

  /*
   * 2.13 — items sold in a branch (restaurant-wide or its own), not
   * archived.
   */
  listItemsForBranch(branchId: string): Promise<MenuItem[]> {
    return many(
      this.knex
        .from(`${S}.mnu_items`)
        .select('*')
        .whereNot('status', 'archived')
        .where((builder) => {
          void builder.whereNull('branch_id').orWhere('branch_id', branchId);
        })
        .orderBy([{ column: 'sort_order' }, { column: 'name' }]),
    );
  }

  findItemView(id: string): Promise<MenuItemView | undefined> {
    return first(this.itemViewQuery().where('i.id', id));
  }

  async listItems(filters: {
    category_id?: string;
    branch_id?: string;
    status?: ItemStatus;
    search?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: MenuItemView[]; total: number }> {
    const apply = (query: Knex.QueryBuilder) => {
      if (filters.category_id)
        void query.where('i.category_id', filters.category_id);
      if (filters.branch_id) {
        const branchId = filters.branch_id;
        void query.where((builder) => {
          void builder
            .whereNull('i.branch_id')
            .orWhere('i.branch_id', branchId);
        });
      }
      if (filters.status) void query.where('i.status', filters.status);
      else void query.whereNot('i.status', 'archived');
      if (filters.search) {
        const term = `%${filters.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
        void query.where((builder) => {
          void builder
            .whereILike('i.name', term)
            .orWhereRaw('i.names::text ILIKE ?', [term])
            .orWhereILike('i.sku', term)
            .orWhereExists(
              this.knex
                .from(`${S}.mnu_item_barcodes as b`)
                .select('b.id')
                .whereRaw('b.item_id = i.id')
                .where('b.barcode', filters.search ?? ''),
            );
        });
      }
    };

    const itemsQuery = this.itemViewQuery()
      .orderBy([
        { column: 'c.sort_order' },
        { column: 'i.sort_order' },
        { column: 'i.created_at' },
      ])
      .limit(filters.limit)
      .offset(filters.offset);
    apply(itemsQuery);

    const countQuery = this.knex
      .from(`${S}.mnu_items as i`)
      .count<{ count: string }[]>('i.id as count');
    apply(countQuery);

    const items = await many<MenuItemView>(itemsQuery);
    const counted: unknown = await countQuery;

    return {
      items,
      total: Number((counted as { count: string }[])[0]?.count ?? 0),
    };
  }

  async insertItem(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('mnu_items')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateItem(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_items')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  findSimilarItem(
    name: string,
    categoryId: string,
    excludeId?: string,
  ): Promise<{ id: string } | undefined> {
    const query = this.knex
      .from(`${S}.mnu_items`)
      .select('id')
      .where({ category_id: categoryId, status: 'active' })
      .whereRaw('lower(trim(name)) = lower(trim(?))', [name]);

    if (excludeId) void query.whereNot('id', excludeId);

    return first(query);
  }

  /* ------------------------------ barcodes ------------------------ */

  listBarcodes(itemId: string): Promise<ItemBarcode[]> {
    return many(
      this.knex
        .from(`${S}.mnu_item_barcodes`)
        .select(
          'id',
          'item_id',
          'barcode',
          'barcode_type',
          'is_primary',
          'created_at',
        )
        .where({ item_id: itemId })
        .orderBy([
          { column: 'is_primary', order: 'desc' },
          { column: 'created_at' },
        ]),
    );
  }

  async insertBarcode(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('mnu_item_barcodes').withSchema(S).insert(data);
  }

  async clearPrimaryBarcode(db: Db, itemId: string): Promise<void> {
    await db('mnu_item_barcodes')
      .withSchema(S)
      .where({ item_id: itemId })
      .update({ is_primary: false });
  }

  async deleteBarcode(itemId: string, barcodeId: string): Promise<number> {
    return this.knex('mnu_item_barcodes')
      .withSchema(S)
      .where({ id: barcodeId, item_id: itemId })
      .delete();
  }

  async findItemIdByBarcode(barcode: string): Promise<string | null> {
    const row = await first<{ item_id: string }>(
      this.knex
        .from(`${S}.mnu_item_barcodes`)
        .select('item_id')
        .where({ barcode }),
    );

    return row?.item_id ?? null;
  }

  /* ------------------------------ modifiers ----------------------- */

  listGroups(
    includeInactive: boolean,
    ids?: string[],
  ): Promise<ModifierGroup[]> {
    const query = this.knex
      .from(`${S}.mnu_modifier_groups as g`)
      .select(
        'g.*',
        this.knex.raw(
          `(SELECT count(*)::int FROM ${S}.mnu_item_modifier_groups l WHERE l.modifier_group_id = g.id) AS item_count`,
        ),
      )
      .orderBy('g.name');

    if (!includeInactive) void query.where('g.status', 'active');
    if (ids) void query.whereIn('g.id', ids);

    return many(query);
  }

  /*
   * 2.12 — where a modifier group is used.
   */
  listGroupItems(
    groupId: string,
  ): Promise<
    { item_id: string; item_name: string; names: object; status: string }[]
  > {
    return many(
      this.knex
        .from(`${S}.mnu_item_modifier_groups as l`)
        .join(`${S}.mnu_items as i`, 'i.id', 'l.item_id')
        .select('i.id as item_id', 'i.name as item_name', 'i.names', 'i.status')
        .where('l.modifier_group_id', groupId)
        .orderBy('i.name'),
    );
  }

  /*
   * 2.10 — options switched off per branch, in one list.
   */
  listAllOverrides(filters: {
    branch_id?: string;
    include_expired: boolean;
    scope: DataScope;
  }): Promise<unknown[]> {
    const query = this.knex
      .from(`${S}.mnu_modifier_option_branch_overrides as o`)
      .join(`${S}.mnu_modifier_options as op`, 'op.id', 'o.modifier_option_id')
      .join(`${S}.mnu_modifier_groups as g`, 'g.id', 'op.modifier_group_id')
      .join(`${S}.branches as b`, 'b.id', 'o.branch_id')
      .leftJoin(`${S}.sec_users as u`, 'u.id', 'o.created_by')
      .select(
        'o.modifier_option_id as option_id',
        'op.name as option_name',
        'op.names as option_names',
        'g.id as group_id',
        'g.name as group_name',
        'g.names as group_names',
        'o.branch_id',
        'b.name as branch_name',
        'o.reason',
        'o.expires_at',
        'o.created_by',
        'u.full_name as created_by_name',
        'o.created_at',
      )
      .orderBy([
        { column: 'b.name' },
        { column: 'g.name' },
        { column: 'op.name' },
      ]);

    if (filters.branch_id) void query.where('o.branch_id', filters.branch_id);
    applyBranchScope(query, 'o.branch_id', filters.scope);

    if (!filters.include_expired) {
      void query.where((builder) => {
        void builder
          .whereNull('o.expires_at')
          .orWhere('o.expires_at', '>', this.knex.fn.now());
      });
    }

    return many(query);
  }

  /*
   * 2.11 — default options of a group (max_select limit).
   */
  async countDefaultOptions(
    db: Db,
    groupId: string,
    excludeOptionId?: string,
  ): Promise<number> {
    const query = db
      .from(`${S}.mnu_modifier_options`)
      .select(db.raw('count(*)::int AS n'))
      .where({
        modifier_group_id: groupId,
        status: 'active',
        is_default: true,
      });

    if (excludeOptionId) void query.whereNot('id', excludeOptionId);

    const row = await first<{ n: number }>(query);

    return row?.n ?? 0;
  }

  findGroup(db: Db, id: string): Promise<ModifierGroup | undefined> {
    return first(db.from(`${S}.mnu_modifier_groups`).select('*').where({ id }));
  }

  async insertGroup(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('mnu_modifier_groups')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateGroup(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_modifier_groups')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async listOptions(
    groupIds: string[],
    includeInactive: boolean,
  ): Promise<ModifierOption[]> {
    if (groupIds.length === 0) return [];

    const query = this.knex
      .from(`${S}.mnu_modifier_options`)
      .select('*')
      .whereIn('modifier_group_id', groupIds)
      .orderBy([{ column: 'sort_order' }, { column: 'created_at' }]);

    if (!includeInactive) void query.where({ status: 'active' });

    const rows = await many<
      Omit<ModifierOption, 'layer_image_url'> & {
        layer_image_path: string | null;
      }
    >(query);

    /*
     * The option keeps the relative path; the API returns the link.
     */
    return rows.map(({ layer_image_path: layerPath, ...option }) => ({
      ...option,
      layer_image_url: publicUrl(layerPath),
    }));
  }

  async findOptionLayerPath(id: string): Promise<string | null> {
    const row = await first<{ layer_image_path: string | null }>(
      this.knex
        .from(`${S}.mnu_modifier_options`)
        .select('layer_image_path')
        .where({ id }),
    );

    return row?.layer_image_path ?? null;
  }

  findOption(id: string): Promise<ModifierOption | undefined> {
    return first(
      this.knex.from(`${S}.mnu_modifier_options`).select('*').where({ id }),
    );
  }

  async insertOptions(
    db: Db,
    rows: Record<string, unknown>[],
  ): Promise<string[]> {
    if (rows.length === 0) return [];

    const inserted = await db('mnu_modifier_options')
      .withSchema(S)
      .insert(rows)
      .returning<{ id: string }[]>('id');

    return inserted.map((row) => row.id);
  }

  async updateOption(id: string, data: Record<string, unknown>): Promise<void> {
    await this.knex('mnu_modifier_options')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async countActiveOptions(db: Db, groupId: string): Promise<number> {
    const row = await first<{ n: number }>(
      db
        .from(`${S}.mnu_modifier_options`)
        .select(db.raw('count(*)::int AS n'))
        .where({ modifier_group_id: groupId, status: 'active' }),
    );

    return row?.n ?? 0;
  }

  listOverrides(optionIds: string[]): Promise<OptionBranchOverride[]> {
    if (optionIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_modifier_option_branch_overrides`)
        .select('*')
        .whereIn('modifier_option_id', optionIds)
        .where((builder) => {
          void builder
            .whereNull('expires_at')
            .orWhere('expires_at', '>', this.knex.fn.now());
        }),
    );
  }

  /*
   * Re-switching off an option replaces the previous record.
   */
  async upsertOverride(data: Record<string, unknown>): Promise<void> {
    await this.knex('mnu_modifier_option_branch_overrides')
      .withSchema(S)
      .insert(data)
      .onConflict(['modifier_option_id', 'branch_id'])
      .merge(['reason', 'expires_at', 'created_by', 'created_at']);
  }

  async deleteOverride(optionId: string, branchId: string): Promise<number> {
    return this.knex('mnu_modifier_option_branch_overrides')
      .withSchema(S)
      .where({ modifier_option_id: optionId, branch_id: branchId })
      .delete();
  }

  /* ------------------------------ item ↔ group -------------------- */

  listItemLinks(itemId: string): Promise<ItemModifierLink[]> {
    return many(
      this.knex
        .from(`${S}.mnu_item_modifier_groups`)
        .select('id', 'item_id', 'modifier_group_id', 'display_order')
        .where({ item_id: itemId })
        .orderBy([{ column: 'display_order' }, { column: 'created_at' }]),
    );
  }

  async insertLink(data: Record<string, unknown>): Promise<void> {
    await this.knex('mnu_item_modifier_groups').withSchema(S).insert(data);
  }

  async updateLink(
    itemId: string,
    groupId: string,
    displayOrder: number,
  ): Promise<number> {
    return this.knex('mnu_item_modifier_groups')
      .withSchema(S)
      .where({ item_id: itemId, modifier_group_id: groupId })
      .update({ display_order: displayOrder });
  }

  async deleteLink(itemId: string, groupId: string): Promise<number> {
    return this.knex('mnu_item_modifier_groups')
      .withSchema(S)
      .where({ item_id: itemId, modifier_group_id: groupId })
      .delete();
  }

  private itemViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.mnu_items as i`)
      .join(`${S}.mnu_categories as c`, 'c.id', 'i.category_id')
      .select(
        ...ITEM_VIEW_COLUMNS,
        this.knex.raw('(i.image_path IS NOT NULL) AS has_image'),
        imageUrlColumn(this.knex),
      );
  }
}

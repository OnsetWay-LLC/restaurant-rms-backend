import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { CostSnapshot } from './recipe-costing.types';
import type {
  ModifierIngredientRow,
  SubstituteRow,
} from './recipe-extras.types';
import type {
  IngredientOption,
  PendingApprovalRow,
  InventoryItemLite,
  Recipe,
  RecipeEdgeRow,
  RecipeIngredient,
  RecipeListRow,
  RecipeVersion,
} from './recipe-book.types';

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
 * RCP B-1a — recipes, versions, ingredients.
 */
@Injectable()
export class RecipeBookRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ recipes ------------------------- */

  private listQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.rcp_recipes as r`)
      .leftJoin(`${S}.mnu_items as mi`, 'mi.id', 'r.menu_item_id')
      .leftJoin(`${S}.inv_items as oi`, 'oi.id', 'r.output_item_id')
      .leftJoin(`${S}.branches as b`, 'b.id', 'r.branch_id')
      .leftJoin(
        `${S}.rcp_recipe_versions as cv`,
        'cv.id',
        'r.current_version_id',
      )
      .leftJoin(`${S}.rcp_recipe_versions as ov`, (join) => {
        void join
          .on('ov.recipe_id', '=', 'r.id')
          .andOnIn('ov.status', ['draft', 'pending_approval']);
      })
      .leftJoin(
        `${S}.rcp_recipe_versions as sv`,
        'sv.id',
        'r.source_version_id',
      )
      .leftJoin(`${S}.rcp_recipes as src`, 'src.id', 'r.source_recipe_id')
      .leftJoin(
        `${S}.rcp_recipe_versions as scv`,
        'scv.id',
        'src.current_version_id',
      )
      .select(
        'r.*',
        'b.name as branch_name',
        'mi.name as menu_item_name',
        'oi.name as output_item_name',
        'cv.version_no as current_version_no',
        'ov.version_no as open_version_no',
        'ov.status as open_version_status',
        'sv.version_no as source_version_no',
        'scv.version_no as source_current_version_no',
        db.raw(
          `CASE WHEN r.source_version_id IS NULL OR src.current_version_id IS NULL THEN NULL
                ELSE src.current_version_id <> r.source_version_id END AS source_outdated`,
        ),
      );
  }

  listRecipes(filters: {
    recipe_type?: string;
    status?: string;
    menu_item_id?: string;
    branch_id?: string;
    search?: string;
  }): Promise<RecipeListRow[]> {
    const query = this.listQuery(this.knex).orderBy([
      { column: 'r.recipe_type' },
      { column: 'r.name' },
      { column: 'b.name', nulls: 'first' },
    ]);

    if (filters.branch_id === 'head_office')
      void query.whereNull('r.branch_id');
    else if (filters.branch_id)
      void query.where('r.branch_id', filters.branch_id);

    if (filters.recipe_type)
      void query.where('r.recipe_type', filters.recipe_type);
    if (filters.status) void query.where('r.status', filters.status);
    else void query.whereNot('r.status', 'archived');
    if (filters.menu_item_id)
      void query.where('r.menu_item_id', filters.menu_item_id);

    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;

      void query.where((builder) => {
        void builder
          .whereILike('r.name', term)
          .orWhereRaw(
            'EXISTS (SELECT 1 FROM jsonb_each_text(r.names) AS n WHERE n.value ILIKE ?)',
            [term],
          )
          .orWhereILike('mi.name', term)
          .orWhereILike('oi.name', term);
      });
    }

    return many(query);
  }

  /*
   * 3.1 — users holding one of the approver roles restaurant-wide
   * (HQ approves every recipe, also the branch copies).
   */
  async approverUserIds(db: Db, roleCodes: string[]): Promise<string[]> {
    if (roleCodes.length === 0) return [];

    const rows = await many<{ user_id: string }>(
      db
        .from(`${S}.sec_user_scope_assignments as usa`)
        .join(`${S}.sec_roles as r`, 'r.id', 'usa.role_id')
        .join(`${S}.sec_users as u`, 'u.id', 'usa.user_id')
        .distinct('usa.user_id')
        .whereIn('r.code', roleCodes)
        .where('r.is_active', true)
        .where('u.status', 'active')
        .where('usa.scope_type', 'tenant')
        .where('usa.effective_from', '<=', db.fn.now())
        .where((builder) => {
          void builder
            .whereNull('usa.effective_to')
            .orWhere('usa.effective_to', '>', db.fn.now());
        }),
    );

    return rows.map((row) => row.user_id);
  }

  findRecipeRow(id: string): Promise<RecipeListRow | undefined> {
    return first(this.listQuery(this.knex).where('r.id', id));
  }

  findRecipe(db: Db, id: string): Promise<Recipe | undefined> {
    const query = db.from(`${S}.rcp_recipes`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findActiveRecipeFor(
    db: Db,
    column: 'menu_item_id' | 'output_item_id',
    value: string,
    branchId: string | null,
  ): Promise<Recipe | undefined> {
    const query = db
      .from(`${S}.rcp_recipes`)
      .select('*')
      .where(column, value)
      .whereNot('status', 'archived');

    if (branchId) void query.where('branch_id', branchId);
    else void query.whereNull('branch_id');

    return first(query);
  }

  async insertRecipe(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('rcp_recipes')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateRecipe(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('rcp_recipes')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  /* ------------------------------ versions ------------------------ */

  listVersions(
    db: Db,
    recipeId: string,
  ): Promise<(RecipeVersion & { yield_uom_code: string })[]> {
    return many(
      db
        .from(`${S}.rcp_recipe_versions as v`)
        .join(`${S}.uom_units as u`, 'u.id', 'v.yield_uom_id')
        .select('v.*', 'u.code as yield_uom_code')
        .where('v.recipe_id', recipeId)
        .orderBy('v.version_no', 'desc'),
    );
  }

  findVersion(
    db: Db,
    recipeId: string,
    versionId: string,
  ): Promise<(RecipeVersion & { yield_uom_code: string }) | undefined> {
    return first(
      db
        .from(`${S}.rcp_recipe_versions as v`)
        .join(`${S}.uom_units as u`, 'u.id', 'v.yield_uom_id')
        .select('v.*', 'u.code as yield_uom_code')
        .where({ 'v.id': versionId, 'v.recipe_id': recipeId }),
    );
  }

  findOpenVersion(
    db: Db,
    recipeId: string,
  ): Promise<RecipeVersion | undefined> {
    return first(
      db
        .from(`${S}.rcp_recipe_versions`)
        .select('*')
        .where({ recipe_id: recipeId })
        .whereIn('status', ['draft', 'pending_approval']),
    );
  }

  async nextVersionNo(db: Db, recipeId: string): Promise<number> {
    const row = await first<{ max: number | null }>(
      db
        .from(`${S}.rcp_recipe_versions`)
        .max('version_no as max')
        .where({ recipe_id: recipeId }),
    );

    return (row?.max ?? 0) + 1;
  }

  async insertVersion(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('rcp_recipe_versions')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateVersion(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('rcp_recipe_versions')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async deleteVersion(db: Db, id: string): Promise<void> {
    await db('rcp_recipe_versions').withSchema(S).where({ id }).delete();
  }

  countVersions(db: Db, recipeId: string): Promise<number> {
    return first<{ count: string }>(
      db
        .from(`${S}.rcp_recipe_versions`)
        .count('id as count')
        .where({ recipe_id: recipeId }),
    ).then((row) => Number(row?.count ?? 0));
  }

  /*
   * Q2 - unit codes by id (portion_uom_code).
   */
  async uomCodes(db: Db, ids: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    if (ids.length === 0) return result;

    const rows = await many<{ id: string; code: string }>(
      db.from(`${S}.uom_units`).select('id', 'code').whereIn('id', ids),
    );

    for (const row of rows) result.set(row.id, row.code);

    return result;
  }

  /* ------------------------------ ingredients --------------------- */

  listIngredients(db: Db, versionIds: string[]): Promise<RecipeIngredient[]> {
    if (versionIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.rcp_recipe_ingredients as g`)
        .join(`${S}.inv_items as i`, 'i.id', 'g.inventory_item_id')
        .join(`${S}.uom_units as u`, 'u.id', 'g.uom_id')
        .join(`${S}.uom_units as bu`, 'bu.id', 'i.base_uom_id')
        .leftJoin(`${S}.rcp_recipes as pr`, (join) => {
          void join
            .on('pr.output_item_id', '=', 'g.inventory_item_id')
            .andOnVal('pr.recipe_type', '=', 'prep')
            .andOnNull('pr.branch_id')
            .andOnVal('pr.status', '<>', 'archived');
        })
        .select(
          'g.id',
          'g.version_id',
          'g.inventory_item_id',
          'i.name as item_name',
          'i.sku as item_sku',
          'g.net_qty',
          'g.uom_id',
          'u.code as uom_code',
          'g.shrinkage_pct',
          'g.gross_qty',
          'g.base_qty',
          'i.base_uom_id',
          'bu.code as base_uom_code',
          'g.is_optional',
          'g.sort_order',
          'g.notes',
          'pr.id as prep_recipe_id',
          'pr.name as prep_recipe_name',
        )
        .whereIn('g.version_id', versionIds)
        .orderBy([{ column: 'g.sort_order' }, { column: 'g.created_at' }]),
    );
  }

  findIngredient(
    db: Db,
    versionId: string,
    ingredientId: string,
  ): Promise<
    | {
        id: string;
        inventory_item_id: string;
        net_qty: string;
        uom_id: string;
        shrinkage_pct: string;
      }
    | undefined
  > {
    return first(
      db
        .from(`${S}.rcp_recipe_ingredients`)
        .select('id', 'inventory_item_id', 'net_qty', 'uom_id', 'shrinkage_pct')
        .where({ id: ingredientId, version_id: versionId }),
    );
  }

  async insertIngredients(
    db: Db,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    if (rows.length > 0)
      await db('rcp_recipe_ingredients').withSchema(S).insert(rows);
  }

  async updateIngredient(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('rcp_recipe_ingredients').withSchema(S).where({ id }).update(data);
  }

  async deleteIngredient(db: Db, id: string): Promise<void> {
    await db('rcp_recipe_ingredients').withSchema(S).where({ id }).delete();
  }

  async copyIngredients(
    db: Db,
    fromVersionId: string,
    toVersionId: string,
  ): Promise<void> {
    await db.raw(
      `INSERT INTO ${S}.rcp_recipe_ingredients
         (version_id, inventory_item_id, net_qty, uom_id, shrinkage_pct, base_qty, is_optional, sort_order, notes)
       SELECT ?, inventory_item_id, net_qty, uom_id, shrinkage_pct, base_qty, is_optional, sort_order, notes
       FROM ${S}.rcp_recipe_ingredients WHERE version_id = ?`,
      [toVersionId, fromVersionId],
    );
  }

  /*
   * RCP B-4b — a new version starts with the spec card of the version it
   * came from (FR-RCP-014); the two cards are edited separately.
   */
  async copySpecCard(
    db: Db,
    fromVersionId: string,
    toVersionId: string,
  ): Promise<void> {
    await db.raw(
      `INSERT INTO ${S}.rcp_spec_cards
         (version_id, photo_path, plating_instructions_ar, plating_instructions_en,
          plating_instructions,
          serving_vessel, prep_time_minutes, cook_time_minutes, updated_by)
       SELECT ?, photo_path, plating_instructions_ar, plating_instructions_en,
              plating_instructions,
              serving_vessel, prep_time_minutes, cook_time_minutes, updated_by
         FROM ${S}.rcp_spec_cards
        WHERE version_id = ?`,
      [toVersionId, fromVersionId],
    );
  }

  ingredientItemIds(db: Db, versionId: string): Promise<string[]> {
    return many<{ inventory_item_id: string }>(
      db
        .from(`${S}.rcp_recipe_ingredients`)
        .select('inventory_item_id')
        .where({ version_id: versionId }),
    ).then((rows) => rows.map((row) => row.inventory_item_id));
  }

  /* ------------------------------ approvals ----------------------- */

  listPending(): Promise<PendingApprovalRow[]> {
    return many(
      this.knex
        .from(`${S}.rcp_recipe_versions as v`)
        .join(`${S}.rcp_recipes as r`, 'r.id', 'v.recipe_id')
        .leftJoin(`${S}.branches as b`, 'b.id', 'r.branch_id')
        .leftJoin(`${S}.sec_users as u`, 'u.id', 'v.submitted_by')
        .select(
          'r.id as recipe_id',
          'r.name as recipe_name',
          'r.names as recipe_names',
          'r.recipe_type',
          'r.branch_id',
          'b.name as branch_name',
          'v.id as version_id',
          'v.version_no',
          'v.submitted_by',
          'u.full_name as submitted_by_name',
          'v.submitted_at',
          this.knex.raw('(r.current_version_id IS NULL) AS is_new_recipe'),
        )
        .where('v.status', 'pending_approval')
        .whereNot('r.status', 'archived')
        .orderBy('v.submitted_at'),
    );
  }

  countIngredients(db: Db, versionId: string): Promise<number> {
    return first<{ count: string }>(
      db
        .from(`${S}.rcp_recipe_ingredients`)
        .count('id as count')
        .where({ version_id: versionId }),
    ).then((row) => Number(row?.count ?? 0));
  }

  findBranch(
    db: Db,
    id: string,
  ): Promise<{ id: string; name: string; status: string } | undefined> {
    return first(
      db.from(`${S}.branches`).select('id', 'name', 'status').where({ id }),
    );
  }

  /* ------------------------------ lookups ------------------------- */

  findInventoryItems(db: Db, ids: string[]): Promise<InventoryItemLite[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.inv_items`)
        .select('id', 'name', 'sku', 'base_uom_id', 'status')
        .whereIn('id', ids),
    );
  }

  findMenuItem(
    db: Db,
    id: string,
  ): Promise<{ id: string; name: string; status: string } | undefined> {
    return first(
      db.from(`${S}.mnu_items`).select('id', 'name', 'status').where({ id }),
    );
  }

  findUnit(
    db: Db,
    id: string,
  ): Promise<{ id: string; code: string } | undefined> {
    return first(db.from(`${S}.uom_units`).select('id', 'code').where({ id }));
  }

  ingredientOptions(search: string | undefined): Promise<IngredientOption[]> {
    const query = this.knex
      .from(`${S}.inv_items as i`)
      .join(`${S}.uom_units as bu`, 'bu.id', 'i.base_uom_id')
      .leftJoin(`${S}.rcp_recipes as pr`, (join) => {
        void join
          .on('pr.output_item_id', '=', 'i.id')
          .andOnVal('pr.recipe_type', '=', 'prep')
          .andOnNull('pr.branch_id')
          .andOnVal('pr.status', '<>', 'archived');
      })
      .select(
        'i.id',
        'i.sku',
        'i.name',
        'i.base_uom_id',
        'bu.code as base_uom_code',
        'i.moving_avg_cost',
        'pr.id as prep_recipe_id',
        'pr.name as prep_recipe_name',
      )
      .where('i.status', 'active')
      .orderBy('i.name')
      .limit(100);

    if (search) {
      const term = `%${search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;

      void query.where((builder) => {
        void builder.whereILike('i.name', term).orWhereILike('i.sku', term);
      });
    }

    return many(query);
  }

  /*
   * Every non-archived recipe with the inventory items of its current
   * and open versions (inventory_item_id null when it has none) — the
   * graph for the sub-recipe checks.
   */
  recipeEdges(db: Db): Promise<RecipeEdgeRow[]> {
    return many(
      db
        .from(`${S}.rcp_recipes as r`)
        .leftJoin(`${S}.rcp_recipe_versions as v`, (join) => {
          void join.on('v.recipe_id', '=', 'r.id').andOn((inner) => {
            void inner
              .on('v.id', '=', 'r.current_version_id')
              .orOnIn('v.status', ['draft', 'pending_approval']);
          });
        })
        .leftJoin(`${S}.rcp_recipe_ingredients as g`, 'g.version_id', 'v.id')
        .distinct(
          'r.id as recipe_id',
          'r.name as recipe_name',
          'r.recipe_type',
          'r.status',
          'r.branch_id',
          'r.output_item_id',
          'g.inventory_item_id',
        )
        .whereNot('r.status', 'archived'),
    );
  }

  /*
   * Non-archived recipes whose current or open version uses the item.
   */
  recipesUsingItem(
    db: Db,
    itemId: string,
    excludeRecipeId: string,
  ): Promise<{ id: string; name: string }[]> {
    return many(
      db
        .from(`${S}.rcp_recipes as r`)
        .join(`${S}.rcp_recipe_versions as v`, (join) => {
          void join.on('v.recipe_id', '=', 'r.id').andOn((inner) => {
            void inner
              .on('v.id', '=', 'r.current_version_id')
              .orOnIn('v.status', ['draft', 'pending_approval']);
          });
        })
        .join(`${S}.rcp_recipe_ingredients as g`, 'g.version_id', 'v.id')
        .distinct('r.id', 'r.name')
        .where('g.inventory_item_id', itemId)
        .whereNot('r.status', 'archived')
        .whereNot('r.id', excludeRecipeId),
    );
  }

  /* ------------------------------ costing ------------------------- */

  itemCosts(
    db: Db,
    ids: string[],
  ): Promise<{ id: string; moving_avg_cost: string; base_uom_id: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.inv_items`)
        .select('id', 'moving_avg_cost', 'base_uom_id')
        .whereIn('id', ids),
    );
  }

  /*
   * Active prep recipes producing these items, head office or the given
   * branch (a branch copy wins over the head-office recipe).
   */
  producers(
    db: Db,
    itemIds: string[],
    branchId: string | null,
  ): Promise<Recipe[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const query = db
      .from(`${S}.rcp_recipes`)
      .select('*')
      .where({ recipe_type: 'prep', status: 'active' })
      .whereIn('output_item_id', itemIds);

    if (branchId) {
      void query.where((builder) => {
        void builder.whereNull('branch_id').orWhere('branch_id', branchId);
      });
    } else {
      void query.whereNull('branch_id');
    }

    return many(query);
  }

  async insertSnapshot(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('rcp_cost_snapshots').withSchema(S).insert(data);
  }

  listSnapshots(recipeId: string): Promise<CostSnapshot[]> {
    return many(
      this.knex
        .from(`${S}.rcp_cost_snapshots as s`)
        .join(`${S}.rcp_recipe_versions as v`, 'v.id', 's.version_id')
        .select(
          's.id',
          's.recipe_id',
          's.version_id',
          'v.version_no',
          's.reason',
          's.cost_total',
          's.cost_per_unit',
          's.cost_complete',
          's.computed_by',
          's.computed_at',
        )
        .where('s.recipe_id', recipeId)
        .orderBy('s.computed_at', 'desc')
        .limit(100),
    );
  }

  /* ------------------------------ modifier ingredients ------------ */

  findModifierOption(
    db: Db,
    id: string,
  ): Promise<
    | {
        id: string;
        name: string;
        status: string;
        group_id: string;
        group_name: string;
      }
    | undefined
  > {
    return first(
      db
        .from(`${S}.mnu_modifier_options as o`)
        .join(`${S}.mnu_modifier_groups as g`, 'g.id', 'o.modifier_group_id')
        .select(
          'o.id',
          'o.name',
          'o.status',
          'g.id as group_id',
          'g.name as group_name',
        )
        .where('o.id', id),
    );
  }

  listModifierIngredients(
    db: Db,
    optionId: string,
  ): Promise<ModifierIngredientRow[]> {
    return many(
      db
        .from(`${S}.rcp_modifier_option_ingredients as m`)
        .join(`${S}.inv_items as i`, 'i.id', 'm.inventory_item_id')
        .join(`${S}.uom_units as u`, 'u.id', 'm.uom_id')
        .join(`${S}.uom_units as bu`, 'bu.id', 'i.base_uom_id')
        .select(
          'm.id',
          'm.inventory_item_id',
          'i.name as item_name',
          'm.direction',
          'm.net_qty',
          'm.uom_id',
          'u.code as uom_code',
          'm.shrinkage_pct',
          'm.base_qty',
          'bu.code as base_uom_code',
          'i.moving_avg_cost',
        )
        .where('m.modifier_option_id', optionId)
        .orderBy([{ column: 'm.direction' }, { column: 'i.name' }]),
    );
  }

  async replaceModifierIngredients(
    db: Db,
    optionId: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    await db('rcp_modifier_option_ingredients')
      .withSchema(S)
      .where({ modifier_option_id: optionId })
      .delete();

    if (rows.length > 0) {
      await db('rcp_modifier_option_ingredients').withSchema(S).insert(rows);
    }
  }

  /* ------------------------------ substitutes --------------------- */

  listSubstitutes(db: Db, recipeId: string): Promise<SubstituteRow[]> {
    return many(
      db
        .from(`${S}.rcp_recipe_substitutes as s`)
        .join(`${S}.inv_items as oi`, 'oi.id', 's.original_item_id')
        .join(`${S}.inv_items as si`, 'si.id', 's.substitute_item_id')
        .select(
          's.*',
          'oi.name as original_item_name',
          'oi.moving_avg_cost as original_unit_cost',
          'si.name as substitute_item_name',
          'si.moving_avg_cost as substitute_unit_cost',
        )
        .where('s.recipe_id', recipeId)
        .orderBy([{ column: 'oi.name' }, { column: 's.created_at' }]),
    );
  }

  findSubstitute(
    db: Db,
    recipeId: string,
    id: string,
  ): Promise<SubstituteRow | undefined> {
    return first(
      db
        .from(`${S}.rcp_recipe_substitutes as s`)
        .join(`${S}.inv_items as oi`, 'oi.id', 's.original_item_id')
        .join(`${S}.inv_items as si`, 'si.id', 's.substitute_item_id')
        .select(
          's.*',
          'oi.name as original_item_name',
          'oi.moving_avg_cost as original_unit_cost',
          'si.name as substitute_item_name',
          'si.moving_avg_cost as substitute_unit_cost',
        )
        .where({ 's.recipe_id': recipeId, 's.id': id }),
    );
  }

  async insertSubstitute(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const [row] = await db('rcp_recipe_substitutes')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateSubstitute(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('rcp_recipe_substitutes').withSchema(S).where({ id }).update(data);
  }

  async deleteSubstitute(db: Db, id: string): Promise<void> {
    await db('rcp_recipe_substitutes').withSchema(S).where({ id }).delete();
  }
}

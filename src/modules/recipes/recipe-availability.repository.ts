import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  AvailabilityLogRow,
  MenuRecipeRow,
} from './recipe-availability.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

/*
 * RCP B-4b — automatic 86 (FR-RCP-012). Reads menu 86 records; writes
 * them only through MenuAvailabilityService.
 */
@Injectable()
export class RecipeAvailabilityRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  activeBranches(db: Db): Promise<{ id: string; name: string }[]> {
    return many(
      db
        .from(`${S}.branches`)
        .select('id', 'name')
        .where({ status: 'active' })
        .orderBy('name'),
    );
  }

  /* the menu item's own name (when no branch check carries it) */
  async menuItemNames(
    db: Db,
    menuItemId: string,
  ): Promise<{ name: string; names: Record<string, string> } | null> {
    const row: unknown = await db
      .from(`${S}.mnu_items`)
      .select('name', 'names')
      .where({ id: menuItemId })
      .first();
    const found = row as
      { name: string | null; names: Record<string, string> | null } | undefined;

    return found ? { name: found.name ?? '', names: found.names ?? {} } : null;
  }

  /*
   * Active menu recipes with an approved version (head office and branch
   * copies), optionally for one menu item.
   */
  menuRecipes(db: Db, menuItemId?: string): Promise<MenuRecipeRow[]> {
    const query = db
      .from(`${S}.rcp_recipes as r`)
      .join(`${S}.mnu_items as mi`, 'mi.id', 'r.menu_item_id')
      .join(`${S}.rcp_recipe_versions as v`, 'v.id', 'r.current_version_id')
      .select(
        'r.id',
        'r.name',
        'r.names as recipe_names',
        'mi.names as menu_item_names',
        'r.menu_item_id',
        'r.branch_id',
        'r.current_version_id',
        'r.auto_86_enabled',
        'r.auto_86_updated_by',
        'r.created_by',
        'mi.name as menu_item_name',
        'mi.status as item_status',
        'mi.branch_id as item_branch_id',
        'v.yield_qty',
      )
      .where({ 'r.recipe_type': 'menu', 'r.status': 'active' });

    if (menuItemId) void query.where('r.menu_item_id', menuItemId);

    return many(query);
  }

  approvedSubstitutes(
    db: Db,
    recipeIds: string[],
  ): Promise<
    {
      recipe_id: string;
      original_item_id: string;
      substitute_item_id: string;
      conversion_ratio: string;
    }[]
  > {
    if (recipeIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.rcp_recipe_substitutes`)
        .select(
          'recipe_id',
          'original_item_id',
          'substitute_item_id',
          'conversion_ratio',
        )
        .whereIn('recipe_id', recipeIds)
        .where({ status: 'approved' }),
    );
  }

  /*
   * Stock per branch × item: every normal warehouse of the branch
   * (in-transit and scrap warehouses are not kitchen stock).
   */
  async branchStock(db: Db, itemIds: string[]): Promise<Map<string, string>> {
    if (itemIds.length === 0) return new Map();

    const rows = await many<{
      branch_id: string;
      item_id: string;
      qty: string;
    }>(
      db
        .from(`${S}.inv_stock_movements as m`)
        .join(`${S}.warehouses as w`, 'w.id', 'm.warehouse_id')
        .select('w.branch_id', 'm.item_id')
        .sum({ qty: 'm.qty_signed' })
        .whereNotNull('w.branch_id')
        .where('w.storage_kind', 'general')
        .whereIn('m.item_id', [...new Set(itemIds)])
        .groupBy('w.branch_id', 'm.item_id'),
    );

    return new Map(
      rows.map((row) => [`${row.branch_id}|${row.item_id}`, row.qty]),
    );
  }

  /*
   * Open 86 records: item|branch → { id, reason, auto }.
   * auto = opened by this check (its log has the suspension id).
   */
  async openSuspensions(
    db: Db,
  ): Promise<
    Map<string, { id: string; reason: string | null; auto: boolean }>
  > {
    const rows = await many<{
      id: string;
      item_id: string;
      branch_id: string;
      reason: string | null;
      auto: boolean;
    }>(
      db
        .from(`${S}.mnu_item_suspensions as s`)
        .select(
          's.id',
          's.item_id',
          's.branch_id',
          's.reason',
          db.raw(
            `(s.source = 'auto' OR EXISTS (SELECT 1 FROM ${S}.rcp_availability_check_log l
                      WHERE l.suspension_id = s.id AND l.action_taken = 'disabled')) as auto`,
          ),
        )
        .whereNull('s.ended_at'),
    );

    return new Map(
      rows.map((row) => [
        `${row.item_id}|${row.branch_id}`,
        { id: row.id, reason: row.reason, auto: row.auto },
      ]),
    );
  }

  async insertLog(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('rcp_availability_check_log').withSchema(S).insert(data);
  }

  recentLog(
    db: Db,
    recipeIds: string[],
    limit: number,
  ): Promise<AvailabilityLogRow[]> {
    if (recipeIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.rcp_availability_check_log as l`)
        .join(`${S}.branches as b`, 'b.id', 'l.branch_id')
        .select('l.*', 'b.name as branch_name')
        .whereIn('l.recipe_id', recipeIds)
        .orderBy('l.checked_at', 'desc')
        .limit(limit),
    );
  }

  async setAuto86(
    db: Db,
    recipeId: string,
    enabled: boolean,
    actorUserId: string,
  ): Promise<void> {
    await db('rcp_recipes').withSchema(S).where({ id: recipeId }).update({
      auto_86_enabled: enabled,
      auto_86_updated_by: actorUserId,
      auto_86_updated_at: db.fn.now(),
    });
  }

  async markRun(db: Db): Promise<void> {
    await db('rcp_settings')
      .withSchema(S)
      .where({ id: 1 })
      .update({ auto_86_last_run_at: db.fn.now() });
  }

  async tryLock(trx: Knex.Transaction): Promise<boolean> {
    const result = await trx.raw<{ rows: { locked: boolean }[] }>(
      `SELECT pg_try_advisory_xact_lock(hashtext('rcp_auto_86')) AS locked`,
    );

    return result.rows[0]?.locked === true;
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import {
  assertBranchInScope,
  isBranchInScope,
} from '../../auth/authorization/data-scope';
import { publicUrl } from '../../common/uploads/public-uploads';
import { DatabaseService } from '../../database/database.service';

import { APP } from './kds.types';

interface RecipeRow {
  id: string;
  name: string;
  names: Record<string, string>;
  recipe_type: string;
  branch_id: string | null;
  branch_name: string | null;
  current_version_id: string | null;
}

interface VersionRow {
  id: string;
  version_no: number;
  yield_qty: string;
  yield_uom_code: string;
  portion_size: string | null;
  portion_tolerance_pct: string;
  portion_uom_code: string | null;
}

interface IngredientRow {
  inventory_item_id: string;
  item_name: string;
  net_qty: string;
  uom_code: string;
  is_optional: boolean;
  notes: string | null;
  sort_order: number;
}

interface ModifierIngredientRow {
  inventory_item_id: string;
  item_name: string;
  direction: 'add' | 'remove';
  net_qty: string;
  uom_code: string;
  option_name: string;
}

interface ViewIngredient {
  item_name: string;
  net_qty: string;
  uom_code: string;
  is_optional: boolean;
  notes: string | null;
  sort_order: number;
  from_modifier: string | null;
}

const MODIFIER_SORT = 90;

function qty(value: Decimal): string {
  return value.toDecimalPlaces(4).toString();
}

/*
 * A1 / A2 - the recipe of a dish on the kitchen screen. Read by `kds.ticket.view`
 * (the cook) WITHOUT `rcp.recipe.view`; only the APPROVED version is shown.
 */
@Injectable()
export class KdsRecipesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * recipe_id per menu item for one branch: the branch copy when it has an
   * approved version, else the head-office recipe (null = no approved recipe).
   */
  async recipeIdsFor(
    branchId: string,
    menuItemIds: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    if (menuItemIds.length === 0) return result;

    const rows = await this.db()('rcp_recipes')
      .withSchema(APP)
      .where({ recipe_type: 'menu' })
      .whereNot('status', 'archived')
      .whereNotNull('current_version_id')
      .whereIn('menu_item_id', [...new Set(menuItemIds)])
      .andWhere((b) => {
        void b.whereNull('branch_id').orWhere('branch_id', branchId);
      })
      .select<{ id: string; menu_item_id: string; branch_id: string | null }[]>(
        'id',
        'menu_item_id',
        'branch_id',
      );

    for (const row of rows) {
      const known = result.has(row.menu_item_id);

      /* a branch copy always wins over the head-office recipe */
      if (!known || row.branch_id !== null)
        result.set(row.menu_item_id, row.id);
    }

    return result;
  }

  /* A1(b): the recipe of one ticket item, per ONE plate, with the chosen add-ons */
  async forItem(itemId: string, scope: DataScope) {
    const item = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .join('pos_order_lines as l', 'l.id', 'i.line_id')
      .where('i.id', itemId)
      .select<{ line_id: string; branch_id: string; menu_item_id: string }[]>(
        'i.line_id',
        't.branch_id',
        'l.item_id as menu_item_id',
      )
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'KDS_ITEM_NOT_FOUND',
        message: 'The ticket item was not found.',
      });
    }

    assertBranchInScope(scope, item.branch_id);

    const recipeId = (
      await this.recipeIdsFor(item.branch_id, [item.menu_item_id])
    ).get(item.menu_item_id);

    if (!recipeId) throw this.noRecipe();

    const optionIds = (
      await this.db()('pos_order_line_modifiers')
        .withSchema(APP)
        .where({ line_id: item.line_id })
        .select<{ option_id: string }[]>('option_id')
    ).map((m) => m.option_id);

    return this.view(recipeId, { perPlate: true, optionIds });
  }

  /* A2: the approved recipes a branch can cook (branch copies replace their source) */
  async book(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const rows = await this.db()('rcp_recipes as r')
      .withSchema(APP)
      .leftJoin('branches as b', 'b.id', 'r.branch_id')
      .leftJoin('mnu_items as mi', 'mi.id', 'r.menu_item_id')
      .leftJoin('inv_items as oi', 'oi.id', 'r.output_item_id')
      .whereNot('r.status', 'archived')
      .whereNotNull('r.current_version_id')
      .andWhere((w) => {
        void w.whereNull('r.branch_id').orWhere('r.branch_id', branchId);
      })
      .orderBy('r.recipe_type')
      .orderBy('r.name')
      .select<
        {
          id: string;
          name: string;
          names: Record<string, string>;
          recipe_type: string;
          branch_id: string | null;
          branch_name: string | null;
          source_recipe_id: string | null;
          menu_item_name: string | null;
          output_item_name: string | null;
          current_version_id: string;
        }[]
      >(
        'r.id',
        'r.name',
        'r.names',
        'r.recipe_type',
        'r.branch_id',
        'b.name as branch_name',
        'r.source_recipe_id',
        'mi.name as menu_item_name',
        'oi.name as output_item_name',
        'r.current_version_id',
      );
    const replaced = new Set(
      rows.flatMap((r) =>
        r.branch_id !== null && r.source_recipe_id ? [r.source_recipe_id] : [],
      ),
    );

    return rows.filter((r) => !replaced.has(r.id));
  }

  /* A2: one approved recipe as written (the version's quantities, no add-ons) */
  async one(id: string, scope: DataScope) {
    return this.view(id, { perPlate: false, optionIds: [] }, scope);
  }

  /* ---------------- shared ---------------- */

  private noRecipe(): NotFoundException {
    return new NotFoundException({
      code: 'RECIPE_NOT_FOUND',
      message: 'There is no approved recipe for this dish.',
    });
  }

  private async view(
    recipeId: string,
    mode: { perPlate: boolean; optionIds: string[] },
    scope?: DataScope,
  ) {
    const recipe = await this.db()('rcp_recipes as r')
      .withSchema(APP)
      .leftJoin('branches as b', 'b.id', 'r.branch_id')
      .where('r.id', recipeId)
      .whereNot('r.status', 'archived')
      .select<RecipeRow[]>(
        'r.id',
        'r.name',
        'r.names',
        'r.recipe_type',
        'r.branch_id',
        'b.name as branch_name',
        'r.current_version_id',
      )
      .first();

    if (!recipe || !recipe.current_version_id) throw this.noRecipe();

    if (
      scope &&
      recipe.branch_id &&
      !isBranchInScope(scope, recipe.branch_id)
    ) {
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'There is no approved recipe for this dish.',
      });
    }

    const version = await this.db()('rcp_recipe_versions as v')
      .withSchema(APP)
      .join('uom_units as u', 'u.id', 'v.yield_uom_id')
      .leftJoin('uom_units as pu', 'pu.id', 'v.portion_uom_id')
      .where('v.id', recipe.current_version_id)
      .select<VersionRow[]>(
        'v.id',
        'v.version_no',
        'v.yield_qty',
        'u.code as yield_uom_code',
        'v.portion_size',
        'v.portion_tolerance_pct',
        'pu.code as portion_uom_code',
      )
      .first();

    if (!version) throw this.noRecipe();

    const rows = await this.db()('rcp_recipe_ingredients as g')
      .withSchema(APP)
      .join('inv_items as i', 'i.id', 'g.inventory_item_id')
      .join('uom_units as u', 'u.id', 'g.uom_id')
      .where('g.version_id', version.id)
      .orderBy([{ column: 'g.sort_order' }, { column: 'g.created_at' }])
      .select<IngredientRow[]>(
        'g.inventory_item_id',
        'i.name as item_name',
        'g.net_qty',
        'u.code as uom_code',
        'g.is_optional',
        'g.notes',
        'g.sort_order',
      );
    const yieldQty = new Decimal(version.yield_qty);
    /* the app divides by yield_qty itself when it scales; for a ticket item we hand over ONE plate */
    const divisor = mode.perPlate && yieldQty.gt(0) ? yieldQty : new Decimal(1);
    const lines: (ViewIngredient & { inventory_item_id: string | null })[] =
      rows.map((r) => ({
        inventory_item_id: r.inventory_item_id,
        item_name: r.item_name,
        net_qty: qty(new Decimal(r.net_qty).div(divisor)),
        uom_code: r.uom_code,
        is_optional: r.is_optional,
        notes: r.notes,
        sort_order: r.sort_order,
        from_modifier: null,
      }));

    if (mode.perPlate && mode.optionIds.length > 0) {
      await this.applyModifiers(lines, mode.optionIds);
    }

    const portion = version.portion_size
      ? new Decimal(version.portion_size)
      : null;
    const tolerance = portion
      ? portion.mul(version.portion_tolerance_pct).div(100)
      : null;
    const card = await this.db()('rcp_spec_cards')
      .withSchema(APP)
      .where({ version_id: version.id })
      .select<
        {
          photo_path: string | null;
          plating_instructions: Record<string, string> | null;
          preparation_steps: Record<string, string> | null;
          serving_vessel: string | null;
          prep_time_minutes: number | null;
          cook_time_minutes: number | null;
        }[]
      >(
        'photo_path',
        'plating_instructions',
        'preparation_steps',
        'serving_vessel',
        'prep_time_minutes',
        'cook_time_minutes',
      )
      .first();
    const steps = card?.preparation_steps;

    return {
      id: recipe.id,
      name: recipe.name,
      names: recipe.names,
      recipe_type: recipe.recipe_type,
      branch_name: recipe.branch_name,
      current_version: {
        version_no: version.version_no,
        yield_qty: mode.perPlate ? '1' : version.yield_qty,
        yield_uom_code: version.yield_uom_code,
        portion_size: version.portion_size,
        portion_uom_code: version.portion_uom_code,
        portion_min:
          portion && tolerance ? qty(portion.minus(tolerance)) : null,
        portion_max: portion && tolerance ? qty(portion.plus(tolerance)) : null,
        ingredients: lines.map((l) => ({
          item_name: l.item_name,
          net_qty: l.net_qty,
          uom_code: l.uom_code,
          is_optional: l.is_optional,
          notes: l.notes,
          sort_order: l.sort_order,
          from_modifier: l.from_modifier,
        })),
      },
      spec_card: {
        photo_url: publicUrl(card?.photo_path ?? null),
        plating_instructions: card?.plating_instructions ?? {},
        preparation_steps:
          steps && Object.keys(steps).length > 0 ? steps : null,
        serving_vessel: card?.serving_vessel ?? null,
        prep_time_minutes: card?.prep_time_minutes ?? null,
        cook_time_minutes: card?.cook_time_minutes ?? null,
      },
    };
  }

  /* add-ons: 'add' becomes a new line (one plate), 'remove' lowers or removes the line of that item */
  private async applyModifiers(
    lines: (ViewIngredient & { inventory_item_id: string | null })[],
    optionIds: string[],
  ): Promise<void> {
    const mods = await this.db()('rcp_modifier_option_ingredients as m')
      .withSchema(APP)
      .join('inv_items as i', 'i.id', 'm.inventory_item_id')
      .join('uom_units as u', 'u.id', 'm.uom_id')
      .join('mnu_modifier_options as o', 'o.id', 'm.modifier_option_id')
      .whereIn('m.modifier_option_id', optionIds)
      .select<ModifierIngredientRow[]>(
        'm.inventory_item_id',
        'i.name as item_name',
        'm.direction',
        'm.net_qty',
        'u.code as uom_code',
        'o.name as option_name',
      );

    for (const mod of mods) {
      if (mod.direction === 'add') {
        lines.push({
          inventory_item_id: mod.inventory_item_id,
          item_name: mod.item_name,
          net_qty: qty(new Decimal(mod.net_qty)),
          uom_code: mod.uom_code,
          is_optional: false,
          notes: null,
          sort_order: MODIFIER_SORT,
          from_modifier: mod.option_name,
        });
        continue;
      }

      const at = lines.findIndex(
        (l) =>
          l.inventory_item_id === mod.inventory_item_id &&
          l.uom_code === mod.uom_code &&
          l.from_modifier === null,
      );

      if (at < 0) continue;

      const left = new Decimal(lines[at].net_qty).minus(mod.net_qty);

      if (left.lte(0)) lines.splice(at, 1);
      else lines[at].net_qty = qty(left);
    }
  }
}

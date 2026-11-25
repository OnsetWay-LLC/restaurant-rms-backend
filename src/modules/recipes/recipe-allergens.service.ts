import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { ALLERGENS } from '../menu/menu.types';
import type { Allergen } from '../menu/menu.types';

import type {
  MatrixQueryDto,
  NutritionValuesDto,
  SetItemAllergenDataDto,
  SetRecipeAllergensDto,
  SetRecipeNutritionDto,
} from './dto/recipe-n8.dto';

const S = 'app';
const MAX_LEVELS = 5;
const NUTRIENTS = [
  'calories',
  'protein_g',
  'carbs_g',
  'fat_g',
  'sodium_mg',
] as const;

type Nutrient = (typeof NUTRIENTS)[number];
type NutritionMap = Record<Nutrient, string>;

interface RecipeLite {
  id: string;
  recipe_type: 'menu' | 'prep';
  name: string;
  names: Record<string, string> | null;
  menu_item_id: string | null;
  output_item_id: string | null;
  branch_id: string | null;
  current_version_id: string | null;
  yield_qty: string | null;
}

interface IngredientLite {
  version_id: string;
  inventory_item_id: string;
  base_qty: string;
  shrinkage_pct: string;
  is_optional: boolean;
}

interface OverrideRow {
  version_id: string;
  allergens: Allergen[];
  reason: string | null;
  updated_by: string | null;
  updated_at: Date;
}

interface ItemNutritionRow {
  item_id: string;
  ref_qty: string;
  calories: string | null;
  protein_g: string | null;
  carbs_g: string | null;
  fat_g: string | null;
  sodium_mg: string | null;
}

interface VersionNutritionRow {
  version_id: string;
  calories: string | null;
  protein_g: string | null;
  carbs_g: string | null;
  fat_g: string | null;
  sodium_mg: string | null;
  computed_method: 'manual';
  updated_by: string | null;
  updated_at: Date;
}

interface Graph {
  recipes: Map<string, RecipeLite>;
  prepByOutput: Map<string, RecipeLite>;
  ingredients: Map<string, IngredientLite[]>;
  itemAllergens: Map<string, Allergen[]>;
  itemNutrition: Map<string, ItemNutritionRow>;
  overrides: Map<string, OverrideRow>;
  itemNames: Map<string, string>;
}

export interface AllergenSource {
  allergen: Allergen;
  from_items: string[];
}

export interface RecipeAllergenView {
  recipe_id: string;
  recipe_name: string;
  /* X1_REMAINING: names per menu language */
  recipe_names: Record<string, string>;
  version_id: string | null;
  derived: AllergenSource[];
  manual: {
    allergens: Allergen[];
    reason: string | null;
    updated_by: string | null;
    updated_at: Date;
  } | null;
  effective: Allergen[];
  source: 'auto' | 'manual';
  manually_reviewed: boolean;
}

export interface RecipeNutritionView {
  recipe_id: string;
  version_id: string | null;
  available: boolean;
  computed_method: 'manual' | 'computed' | null;
  per_yield_unit: NutritionMap | null;
  missing_items: string[];
  message: string | null;
}

export interface AllergenMatrix {
  allergens: readonly Allergen[];
  rows: {
    recipe_id: string;
    recipe_name: string;
    recipe_names: Record<string, string>;
    recipe_type: 'menu' | 'prep';
    menu_item_id: string | null;
    source: 'auto' | 'manual';
    cells: Record<Allergen, boolean>;
  }[];
}

export interface ItemAllergenData {
  item_id: string;
  sku: string;
  name: string;
  allergens: Allergen[];
  nutrition: {
    ref_qty: string;
    calories: string | null;
    protein_g: string | null;
    carbs_g: string | null;
    fat_g: string | null;
    sodium_mg: string | null;
  } | null;
}

const NO_DATA = 'المعلومات الغذائية غير متوفرة حاليًا';

/*
 * N8_MISC / FR-RCP-015 + BR-RCP-14 - the allergen matrix and nutrition of
 * a recipe are DERIVED from its ingredients (including prep sub-recipes up
 * to 5 levels). A chef may replace the allergen list of a version: that
 * manual list is flagged "manually reviewed" and always wins for that
 * version; the next version starts automatic again. Principle of caution:
 * an allergen from any single ingredient is listed.
 */
@Injectable()
export class RecipeAllergensService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------------------- recipe views ------------------------- */

  async allergens(
    recipeId: string,
    versionId?: string,
  ): Promise<RecipeAllergenView> {
    const graph = await this.loadGraph();
    const recipe = this.recipeOf(graph, recipeId);
    const version = versionId ?? recipe.current_version_id;

    if (versionId) await this.assertVersion(recipeId, versionId, graph);

    const derived = this.derive(graph, recipe, version, 0, new Set<string>());
    const manual = version ? (graph.overrides.get(version) ?? null) : null;
    const effective = manual ? manual.allergens : [...derived.keys()].sort();

    return {
      recipe_id: recipe.id,
      recipe_name: recipe.name,
      recipe_names: recipe.names ?? {},
      version_id: version,
      derived: [...derived.entries()]
        .map(([allergen, items]) => ({
          allergen,
          from_items: [...items].sort(),
        }))
        .sort((a, b) => a.allergen.localeCompare(b.allergen)),
      manual: manual
        ? {
            allergens: manual.allergens,
            reason: manual.reason,
            updated_by: manual.updated_by,
            updated_at: manual.updated_at,
          }
        : null,
      effective,
      source: manual ? 'manual' : 'auto',
      manually_reviewed: Boolean(manual),
    };
  }

  async setAllergens(
    recipeId: string,
    dto: SetRecipeAllergensDto,
    userId: string,
  ): Promise<RecipeAllergenView> {
    const graph = await this.loadGraph();
    const recipe = this.recipeOf(graph, recipeId);
    const versionId = dto.version_id ?? recipe.current_version_id;

    if (!versionId) {
      throw new UnprocessableEntityException({
        code: 'NO_APPROVED_VERSION',
        message:
          'The recipe has no approved version yet (a draft version does not count).',
      });
    }

    await this.assertVersion(recipeId, versionId, graph);

    if (dto.revert_to_auto) {
      if (dto.confirm_revert !== true) {
        throw new ConflictException({
          code: 'CONFIRM_REQUIRED',
          message:
            'Going back to the automatic list drops the manual review. Send confirm_revert=true to confirm.',
        });
      }

      await this.db()('rcp_version_allergen_overrides')
        .withSchema(S)
        .where({ version_id: versionId })
        .delete();
      await this.audit(
        recipeId,
        versionId,
        'allergens.reverted_to_auto',
        dto.reason ?? null,
        userId,
      );

      return this.allergens(recipeId, versionId);
    }

    if (!dto.allergens) {
      throw new UnprocessableEntityException({
        code: 'ALLERGENS_REQUIRED',
        message:
          'Send the reviewed allergens list (it may be empty), or revert_to_auto.',
      });
    }

    const list = [...new Set(dto.allergens)].sort();
    const before = graph.overrides.get(versionId)?.allergens ?? null;

    await this.db()('rcp_version_allergen_overrides')
      .withSchema(S)
      .insert({
        version_id: versionId,
        allergens: list,
        reason: dto.reason ?? null,
        updated_by: userId,
        updated_at: new Date(),
      })
      .onConflict('version_id')
      .merge();
    await this.audit(
      recipeId,
      versionId,
      'allergens.manual_set',
      dto.reason ?? null,
      userId,
      { before, after: list },
    );

    return this.allergens(recipeId, versionId);
  }

  /* writes the effective list to the menu item (POS / online menu / QR show it) */
  async applyToMenu(
    recipeId: string,
  ): Promise<{ menu_item_id: string; allergens: Allergen[] }> {
    const view = await this.allergens(recipeId);
    const graph = await this.loadGraph();
    const recipe = this.recipeOf(graph, recipeId);

    if (recipe.recipe_type !== 'menu' || !recipe.menu_item_id) {
      throw new UnprocessableEntityException({
        code: 'NOT_A_MENU_RECIPE',
        message:
          'Only a menu recipe can update the allergens of its menu item.',
      });
    }

    /* E1: nothing is derived from a recipe without an approved version, so the menu item keeps its own list */
    if (!view.version_id) {
      throw new ConflictException({
        code: 'NO_APPROVED_VERSION',
        message:
          'The recipe has no approved version yet, so the allergens of the menu item were not changed.',
      });
    }

    await this.db()('mnu_items')
      .withSchema(S)
      .where({ id: recipe.menu_item_id })
      .update({ allergens: view.effective, updated_at: new Date() });

    return { menu_item_id: recipe.menu_item_id, allergens: view.effective };
  }

  async nutrition(
    recipeId: string,
    versionId?: string,
  ): Promise<RecipeNutritionView> {
    const graph = await this.loadGraph();
    const recipe = this.recipeOf(graph, recipeId);
    const version = versionId ?? recipe.current_version_id;

    if (!version) {
      return this.noNutrition(recipe.id, null, []);
    }

    const manual = await this.db()('rcp_version_nutrition')
      .withSchema(S)
      .where({ version_id: version })
      .select<VersionNutritionRow[]>('*')
      .first();

    if (manual) {
      return {
        recipe_id: recipe.id,
        version_id: version,
        available: true,
        computed_method: 'manual',
        per_yield_unit: {
          calories: manual.calories ?? '0',
          protein_g: manual.protein_g ?? '0',
          carbs_g: manual.carbs_g ?? '0',
          fat_g: manual.fat_g ?? '0',
          sodium_mg: manual.sodium_mg ?? '0',
        },
        missing_items: [],
        message: null,
      };
    }

    const totals: Record<Nutrient, Decimal> = {
      calories: new Decimal(0),
      protein_g: new Decimal(0),
      carbs_g: new Decimal(0),
      fat_g: new Decimal(0),
      sodium_mg: new Decimal(0),
    };
    const missing = new Set<string>();

    this.sumNutrition(
      graph,
      recipe,
      version,
      new Decimal(1),
      0,
      new Set<string>(),
      totals,
      missing,
    );

    const yieldQty = new Decimal(
      recipe.yield_qty && new Decimal(recipe.yield_qty).gt(0)
        ? recipe.yield_qty
        : 1,
    );

    if (missing.size > 0 || !graph.ingredients.get(version)?.length) {
      return this.noNutrition(
        recipe.id,
        version,
        [...missing].map((id) => graph.itemNames.get(id) ?? id),
      );
    }

    return {
      recipe_id: recipe.id,
      version_id: version,
      available: true,
      computed_method: 'computed',
      per_yield_unit: {
        calories: totals.calories.div(yieldQty).toFixed(3),
        protein_g: totals.protein_g.div(yieldQty).toFixed(3),
        carbs_g: totals.carbs_g.div(yieldQty).toFixed(3),
        fat_g: totals.fat_g.div(yieldQty).toFixed(3),
        sodium_mg: totals.sodium_mg.div(yieldQty).toFixed(3),
      },
      missing_items: [],
      message: null,
    };
  }

  async setNutrition(
    recipeId: string,
    dto: SetRecipeNutritionDto,
    userId: string,
  ): Promise<RecipeNutritionView> {
    const graph = await this.loadGraph();
    const recipe = this.recipeOf(graph, recipeId);
    const versionId = dto.version_id ?? recipe.current_version_id;

    if (!versionId) {
      throw new UnprocessableEntityException({
        code: 'NO_APPROVED_VERSION',
        message:
          'The recipe has no approved version yet (a draft version does not count).',
      });
    }

    await this.assertVersion(recipeId, versionId, graph);

    if (dto.revert_to_computed) {
      await this.db()('rcp_version_nutrition')
        .withSchema(S)
        .where({ version_id: versionId })
        .delete();
      await this.audit(
        recipeId,
        versionId,
        'nutrition.reverted_to_computed',
        null,
        userId,
      );

      return this.nutrition(recipeId, versionId);
    }

    const given = NUTRIENTS.filter((key) => dto[key] !== undefined);

    if (given.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NUTRITION_REQUIRED',
        message:
          'Send at least one value (calories, protein_g, carbs_g, fat_g, sodium_mg).',
      });
    }

    await this.db()('rcp_version_nutrition')
      .withSchema(S)
      .insert({
        version_id: versionId,
        calories: dto.calories ?? null,
        protein_g: dto.protein_g ?? null,
        carbs_g: dto.carbs_g ?? null,
        fat_g: dto.fat_g ?? null,
        sodium_mg: dto.sodium_mg ?? null,
        computed_method: 'manual',
        updated_by: userId,
        updated_at: new Date(),
      })
      .onConflict('version_id')
      .merge();
    await this.audit(
      recipeId,
      versionId,
      'nutrition.manual_set',
      null,
      userId,
      { values: this.valuesOf(dto) },
    );

    return this.nutrition(recipeId, versionId);
  }

  /* ------------------------------ matrix ----------------------------- */

  async matrix(query: MatrixQueryDto): Promise<AllergenMatrix> {
    const graph = await this.loadGraph();
    const search = query.search?.trim().toLowerCase();
    const rows: AllergenMatrix['rows'] = [];

    for (const recipe of [...graph.recipes.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (query.recipe_type && recipe.recipe_type !== query.recipe_type)
        continue;
      if (search && !recipe.name.toLowerCase().includes(search)) continue;

      const derived = this.derive(
        graph,
        recipe,
        recipe.current_version_id,
        0,
        new Set<string>(),
      );
      const manual = recipe.current_version_id
        ? graph.overrides.get(recipe.current_version_id)
        : undefined;
      const effective = new Set<Allergen>(
        manual ? manual.allergens : [...derived.keys()],
      );
      const cells = {} as Record<Allergen, boolean>;

      for (const allergen of ALLERGENS)
        cells[allergen] = effective.has(allergen);

      rows.push({
        recipe_id: recipe.id,
        recipe_name: recipe.name,
        recipe_names: recipe.names ?? {},
        recipe_type: recipe.recipe_type,
        menu_item_id: recipe.menu_item_id,
        source: manual ? 'manual' : 'auto',
        cells,
      });
    }

    return { allergens: ALLERGENS, rows };
  }

  /* --------------------- ingredient (INV) level data ----------------- */

  async itemData(
    search?: string,
    onlyWithData = false,
  ): Promise<ItemAllergenData[]> {
    const items = await this.db()('inv_items as i')
      .withSchema(S)
      .leftJoin('rcp_item_nutrition as n', 'n.item_id', 'i.id')
      .modify((builder) => {
        if (search)
          void builder.whereRaw('(i.name ILIKE ? OR i.sku ILIKE ?)', [
            `%${search}%`,
            `%${search}%`,
          ]);
      })
      .orderBy('i.name')
      .limit(500)
      .select<(ItemNutritionRow & { id: string; sku: string; name: string })[]>(
        'i.id',
        'i.sku',
        'i.name',
        'n.item_id',
        'n.ref_qty',
        'n.calories',
        'n.protein_g',
        'n.carbs_g',
        'n.fat_g',
        'n.sodium_mg',
      );
    const allergens = await this.db()('rcp_item_allergens')
      .withSchema(S)
      .select<{ item_id: string; allergen_code: Allergen }[]>(
        'item_id',
        'allergen_code',
      );
    const byItem = new Map<string, Allergen[]>();

    for (const row of allergens) {
      byItem.set(row.item_id, [
        ...(byItem.get(row.item_id) ?? []),
        row.allergen_code,
      ]);
    }

    const result = items.map((row) => ({
      item_id: row.id,
      sku: row.sku,
      name: row.name,
      allergens: (byItem.get(row.id) ?? []).sort(),
      nutrition: row.item_id
        ? {
            ref_qty: row.ref_qty,
            calories: row.calories,
            protein_g: row.protein_g,
            carbs_g: row.carbs_g,
            fat_g: row.fat_g,
            sodium_mg: row.sodium_mg,
          }
        : null,
    }));

    return onlyWithData
      ? result.filter((row) => row.allergens.length > 0 || row.nutrition)
      : result;
  }

  async setItemData(
    itemId: string,
    dto: SetItemAllergenDataDto,
    userId: string,
  ): Promise<ItemAllergenData> {
    const item = await this.db()('inv_items')
      .withSchema(S)
      .where({ id: itemId })
      .select<{ id: string }[]>('id')
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    await this.db().transaction(async (trx) => {
      if (dto.allergens) {
        await trx('rcp_item_allergens')
          .withSchema(S)
          .where({ item_id: itemId })
          .delete();

        const list = [...new Set(dto.allergens)];

        if (list.length > 0) {
          await trx('rcp_item_allergens')
            .withSchema(S)
            .insert(
              list.map((code) => ({
                item_id: itemId,
                allergen_code: code,
                created_by: userId,
              })),
            );
        }
      }

      if (dto.nutrition) {
        await trx('rcp_item_nutrition')
          .withSchema(S)
          .insert({
            item_id: itemId,
            ref_qty: new Decimal(dto.ref_qty ?? 1).toFixed(6),
            calories: dto.nutrition.calories ?? null,
            protein_g: dto.nutrition.protein_g ?? null,
            carbs_g: dto.nutrition.carbs_g ?? null,
            fat_g: dto.nutrition.fat_g ?? null,
            sodium_mg: dto.nutrition.sodium_mg ?? null,
            updated_by: userId,
            updated_at: new Date(),
          })
          .onConflict('item_id')
          .merge();
      }
    });

    const rows = await this.itemData(undefined, false);
    const found = rows.find((row) => row.item_id === itemId);

    if (found) return found;

    const direct = await this.db()('inv_items')
      .withSchema(S)
      .where({ id: itemId })
      .select<{ sku: string; name: string }[]>('sku', 'name')
      .first();

    return {
      item_id: itemId,
      sku: direct?.sku ?? '',
      name: direct?.name ?? '',
      allergens: dto.allergens ?? [],
      nutrition: null,
    };
  }

  /* ----------------------------- internals --------------------------- */

  private derive(
    graph: Graph,
    recipe: RecipeLite,
    versionId: string | null,
    level: number,
    path: Set<string>,
  ): Map<Allergen, Set<string>> {
    const result = new Map<Allergen, Set<string>>();

    if (!versionId || level > MAX_LEVELS || path.has(recipe.id)) return result;

    const nextPath = new Set(path).add(recipe.id);

    for (const ingredient of graph.ingredients.get(versionId) ?? []) {
      const name =
        graph.itemNames.get(ingredient.inventory_item_id) ??
        ingredient.inventory_item_id;

      for (const allergen of graph.itemAllergens.get(
        ingredient.inventory_item_id,
      ) ?? []) {
        result.set(
          allergen,
          (result.get(allergen) ?? new Set<string>()).add(name),
        );
      }

      const prep = graph.prepByOutput.get(ingredient.inventory_item_id);

      if (prep && prep.current_version_id) {
        const manual = graph.overrides.get(prep.current_version_id);
        const inner = manual
          ? new Map<Allergen, Set<string>>(
              manual.allergens.map((a) => [
                a,
                new Set<string>([`${prep.name} (reviewed)`]),
              ]),
            )
          : this.derive(
              graph,
              prep,
              prep.current_version_id,
              level + 1,
              nextPath,
            );

        for (const [allergen, from] of inner) {
          const merged = result.get(allergen) ?? new Set<string>();

          for (const entry of from) merged.add(`${name} > ${entry}`);

          result.set(allergen, merged);
        }
      }
    }

    return result;
  }

  /* adds nutrition of version ingredients (net quantity in base unit) times factor into totals */
  private sumNutrition(
    graph: Graph,
    recipe: RecipeLite,
    versionId: string,
    factor: Decimal,
    level: number,
    path: Set<string>,
    totals: Record<Nutrient, Decimal>,
    missing: Set<string>,
  ): void {
    if (level > MAX_LEVELS || path.has(recipe.id)) return;

    const nextPath = new Set(path).add(recipe.id);

    for (const ingredient of graph.ingredients.get(versionId) ?? []) {
      if (ingredient.is_optional) continue;

      const netBase = new Decimal(ingredient.base_qty).times(
        new Decimal(1).minus(new Decimal(ingredient.shrinkage_pct).div(100)),
      );
      const prep = graph.prepByOutput.get(ingredient.inventory_item_id);
      const data = graph.itemNutrition.get(ingredient.inventory_item_id);

      if (data) {
        const scale = netBase.div(data.ref_qty).times(factor);

        for (const key of NUTRIENTS)
          totals[key] = totals[key].plus(
            new Decimal(data[key] ?? 0).times(scale),
          );
      } else if (prep && prep.current_version_id) {
        /* a prep item with no own data: its recipe's nutrition per output unit times the quantity used */
        const batch = new Decimal(
          prep.yield_qty && new Decimal(prep.yield_qty).gt(0)
            ? prep.yield_qty
            : 1,
        );
        const inner: Record<Nutrient, Decimal> = {
          calories: new Decimal(0),
          protein_g: new Decimal(0),
          carbs_g: new Decimal(0),
          fat_g: new Decimal(0),
          sodium_mg: new Decimal(0),
        };

        this.sumNutrition(
          graph,
          prep,
          prep.current_version_id,
          new Decimal(1),
          level + 1,
          nextPath,
          inner,
          missing,
        );

        for (const key of NUTRIENTS)
          totals[key] = totals[key].plus(
            inner[key].div(batch).times(netBase).times(factor),
          );
      } else {
        missing.add(ingredient.inventory_item_id);
      }
    }
  }

  private noNutrition(
    recipeId: string,
    versionId: string | null,
    missing: string[],
  ): RecipeNutritionView {
    return {
      recipe_id: recipeId,
      version_id: versionId,
      available: false,
      computed_method: null,
      per_yield_unit: null,
      missing_items: missing,
      message: NO_DATA,
    };
  }

  private valuesOf(dto: NutritionValuesDto): Record<string, number> {
    const out: Record<string, number> = {};

    for (const key of NUTRIENTS) {
      const value = dto[key];

      if (value !== undefined) out[key] = value;
    }

    return out;
  }

  private recipeOf(graph: Graph, id: string): RecipeLite {
    const recipe = graph.recipes.get(id);

    if (!recipe) {
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found (or is archived).',
      });
    }

    return recipe;
  }

  private async assertVersion(
    recipeId: string,
    versionId: string,
    _graph: Graph,
  ): Promise<void> {
    void _graph;

    const found = await this.db()('rcp_recipe_versions')
      .withSchema(S)
      .where({ id: versionId, recipe_id: recipeId })
      .select<{ id: string }[]>('id')
      .first();

    if (!found) {
      throw new NotFoundException({
        code: 'VERSION_NOT_FOUND',
        message: 'The version does not belong to this recipe.',
      });
    }
  }

  private async audit(
    recipeId: string,
    versionId: string,
    action: string,
    reason: string | null,
    userId: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await this.db()('rcp_allergen_audit')
      .withSchema(S)
      .insert({
        recipe_id: recipeId,
        version_id: versionId,
        action,
        reason,
        actor_user_id: userId,
        details: JSON.stringify(details),
      });
  }

  /* every active recipe with its current version, in a few queries */
  private async loadGraph(): Promise<Graph> {
    const db = this.db();
    const recipeRows = await db('rcp_recipes as r')
      .withSchema(S)
      .leftJoin('rcp_recipe_versions as v', 'v.id', 'r.current_version_id')
      .where('r.status', '<>', 'archived')
      .select<RecipeLite[]>(
        'r.id',
        'r.recipe_type',
        'r.name',
        'r.names',
        'r.menu_item_id',
        'r.output_item_id',
        'r.branch_id',
        'r.current_version_id',
        db.raw('v.yield_qty::text AS yield_qty'),
      );
    const recipes = new Map<string, RecipeLite>();
    const prepByOutput = new Map<string, RecipeLite>();

    for (const recipe of recipeRows) {
      recipes.set(recipe.id, recipe);

      if (recipe.output_item_id) {
        const existing = prepByOutput.get(recipe.output_item_id);

        /* the head-office recipe wins over a branch copy */
        if (
          !existing ||
          (existing.branch_id !== null && recipe.branch_id === null)
        ) {
          prepByOutput.set(recipe.output_item_id, recipe);
        }
      }
    }

    const versionIds = recipeRows
      .map((row) => row.current_version_id)
      .filter((id): id is string => id !== null);
    const ingredientRows = versionIds.length
      ? await db('rcp_recipe_ingredients')
          .withSchema(S)
          .whereIn('version_id', versionIds)
          .select<IngredientLite[]>(
            'version_id',
            'inventory_item_id',
            db.raw('base_qty::text AS base_qty'),
            db.raw('shrinkage_pct::text AS shrinkage_pct'),
            'is_optional',
          )
      : [];
    const ingredients = new Map<string, IngredientLite[]>();

    for (const row of ingredientRows) {
      ingredients.set(row.version_id, [
        ...(ingredients.get(row.version_id) ?? []),
        row,
      ]);
    }

    const allergenRows = await db('rcp_item_allergens')
      .withSchema(S)
      .select<{ item_id: string; allergen_code: Allergen }[]>(
        'item_id',
        'allergen_code',
      );
    const itemAllergens = new Map<string, Allergen[]>();

    for (const row of allergenRows) {
      itemAllergens.set(row.item_id, [
        ...(itemAllergens.get(row.item_id) ?? []),
        row.allergen_code,
      ]);
    }

    const nutritionRows = await db('rcp_item_nutrition')
      .withSchema(S)
      .select<ItemNutritionRow[]>(
        'item_id',
        db.raw('ref_qty::text AS ref_qty'),
        db.raw('calories::text AS calories'),
        db.raw('protein_g::text AS protein_g'),
        db.raw('carbs_g::text AS carbs_g'),
        db.raw('fat_g::text AS fat_g'),
        db.raw('sodium_mg::text AS sodium_mg'),
      );
    const overrideRows = await db('rcp_version_allergen_overrides')
      .withSchema(S)
      .select<OverrideRow[]>(
        'version_id',
        'allergens',
        'reason',
        'updated_by',
        'updated_at',
      );
    const itemIds = [
      ...new Set(ingredientRows.map((row) => row.inventory_item_id)),
    ];
    const nameRows = itemIds.length
      ? await db('inv_items')
          .withSchema(S)
          .whereIn('id', itemIds)
          .select<{ id: string; name: string }[]>('id', 'name')
      : [];

    return {
      recipes,
      prepByOutput,
      ingredients,
      itemAllergens,
      itemNutrition: new Map(nutritionRows.map((row) => [row.item_id, row])),
      overrides: new Map(overrideRows.map((row) => [row.version_id, row])),
      itemNames: new Map(nameRows.map((row) => [row.id, row.name])),
    };
  }
}

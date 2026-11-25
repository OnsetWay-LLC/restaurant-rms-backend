import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { CreateRecipeDto } from './dto/recipe.dto';
import type { ExportQueryDto } from './dto/recipe-n8.dto';
import { RecipeBookService } from './recipe-book.service';

const S = 'app';
const MAX_RECIPES = 500;
const HEADER = [
  'recipe_name',
  'recipe_type',
  'menu_sku',
  'output_sku',
  'yield_qty',
  'yield_uom',
  'ingredient_sku',
  'net_qty',
  'uom',
  'shrinkage_pct',
  'is_optional',
] as const;

export interface RecipeIoIngredient {
  sku: string;
  net_qty: string;
  uom: string;
  shrinkage_pct: string;
  is_optional: boolean;
}

export interface RecipeIoRecipe {
  name: string;
  /* Q2 - name per menu language (JSON only; CSV keeps the first language) */
  names?: Record<string, string>;
  recipe_type: 'menu' | 'prep';
  menu_sku: string | null;
  output_sku: string | null;
  yield_qty: string;
  yield_uom: string;
  ingredients: RecipeIoIngredient[];
}

export interface RecipeExportResult {
  format: 'csv' | 'json';
  file_name: string;
  count: number;
  content: string;
}

export interface RecipeImportIssue {
  recipe: string;
  code: string;
  message: string;
}

export interface RecipeImportResult {
  dry_run: boolean;
  total: number;
  created: { name: string; recipe_id: string }[];
  valid: string[];
  issues: RecipeImportIssue[];
}

interface ExportRow {
  id: string;
  name: string;
  names: Record<string, string> | null;
  recipe_type: 'menu' | 'prep';
  menu_sku: string | null;
  output_sku: string | null;
  yield_qty: string;
  yield_uom: string;
  version_id: string;
}

interface IngredientExportRow {
  version_id: string;
  sku: string;
  net_qty: string;
  uom: string;
  shrinkage_pct: string;
  is_optional: boolean;
}

/*
 * N8_MISC / FR-RCP-016 - recipe import / export. The exchange format uses
 * business codes (SKU, UOM code) instead of ids so it moves between
 * environments. Import only CREATES new draft recipes (they still go
 * through the normal approval); an existing recipe is never modified.
 */
@Injectable()
export class RecipeIoService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly recipeBook: RecipeBookService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async export(query: ExportQueryDto): Promise<RecipeExportResult> {
    const db = this.db();
    const ids = query.ids
      ? query.ids
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id !== '')
      : [];
    const rows = await db('rcp_recipes as r')
      .withSchema(S)
      .join('rcp_recipe_versions as v', 'v.id', 'r.current_version_id')
      .leftJoin('mnu_items as m', 'm.id', 'r.menu_item_id')
      .leftJoin('inv_items as o', 'o.id', 'r.output_item_id')
      .join('uom_units as yu', 'yu.id', 'v.yield_uom_id')
      .where('r.status', '<>', 'archived')
      .modify((builder) => {
        if (query.recipe_type)
          void builder.where('r.recipe_type', query.recipe_type);
        if (ids.length > 0) void builder.whereIn('r.id', ids);
      })
      .orderBy('r.name')
      .limit(MAX_RECIPES)
      .select<ExportRow[]>(
        'r.id',
        'r.name',
        'r.names',
        'r.recipe_type',
        'm.sku as menu_sku',
        'o.sku as output_sku',
        db.raw('v.yield_qty::text AS yield_qty'),
        'yu.code as yield_uom',
        'v.id as version_id',
      );
    const versionIds = rows.map((row) => row.version_id);
    const ingredientRows = versionIds.length
      ? await db('rcp_recipe_ingredients as i')
          .withSchema(S)
          .join('inv_items as it', 'it.id', 'i.inventory_item_id')
          .join('uom_units as u', 'u.id', 'i.uom_id')
          .whereIn('i.version_id', versionIds)
          .orderBy('i.sort_order')
          .select<IngredientExportRow[]>(
            'i.version_id',
            'it.sku',
            db.raw('i.net_qty::text AS net_qty'),
            'u.code as uom',
            db.raw('i.shrinkage_pct::text AS shrinkage_pct'),
            'i.is_optional',
          )
      : [];
    const byVersion = new Map<string, RecipeIoIngredient[]>();

    for (const row of ingredientRows) {
      byVersion.set(row.version_id, [
        ...(byVersion.get(row.version_id) ?? []),
        {
          sku: row.sku,
          net_qty: row.net_qty,
          uom: row.uom,
          shrinkage_pct: row.shrinkage_pct,
          is_optional: row.is_optional,
        },
      ]);
    }

    const recipes: RecipeIoRecipe[] = rows.map((row) => ({
      name: row.name,
      names: row.names ?? undefined,
      recipe_type: row.recipe_type,
      menu_sku: row.menu_sku,
      output_sku: row.output_sku,
      yield_qty: row.yield_qty,
      yield_uom: row.yield_uom,
      ingredients: byVersion.get(row.version_id) ?? [],
    }));
    const stamp = new Date().toISOString().slice(0, 10);

    if (query.format === 'json') {
      return {
        format: 'json',
        file_name: `recipes-${stamp}.json`,
        count: recipes.length,
        content: JSON.stringify({ version: 1, recipes }, null, 2),
      };
    }

    const lines: string[] = [HEADER.join(',')];

    for (const recipe of recipes) {
      const base = [
        recipe.name,
        recipe.recipe_type,
        recipe.menu_sku ?? '',
        recipe.output_sku ?? '',
        recipe.yield_qty,
        recipe.yield_uom,
      ];

      if (recipe.ingredients.length === 0)
        lines.push([...base, '', '', '', '', ''].map(csvCell).join(','));

      for (const ing of recipe.ingredients) {
        lines.push(
          [
            ...base,
            ing.sku,
            ing.net_qty,
            ing.uom,
            ing.shrinkage_pct,
            ing.is_optional ? 'true' : 'false',
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }

    return {
      format: 'csv',
      file_name: `recipes-${stamp}.csv`,
      count: recipes.length,
      content: `\uFEFF${lines.join('\r\n')}\r\n`,
    };
  }

  async import(
    format: 'csv' | 'json',
    content: string,
    dryRun: boolean,
    userId: string,
  ): Promise<RecipeImportResult> {
    const parsed =
      format === 'json' ? this.parseJson(content) : this.parseCsv(content);

    if (parsed.length === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_EMPTY',
        message: 'The file has no recipes.',
      });
    }

    if (parsed.length > MAX_RECIPES) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_TOO_LARGE',
        message: `At most ${MAX_RECIPES} recipes per file.`,
      });
    }

    const db = this.db();
    const skus = new Set<string>();
    const uoms = new Set<string>();

    for (const recipe of parsed) {
      if (recipe.menu_sku) skus.add(recipe.menu_sku);
      if (recipe.output_sku) skus.add(recipe.output_sku);

      uoms.add(recipe.yield_uom);

      for (const ing of recipe.ingredients) {
        skus.add(ing.sku);
        uoms.add(ing.uom);
      }
    }

    const inv = await db('inv_items')
      .withSchema(S)
      .whereIn('sku', [...skus])
      .select<{ id: string; sku: string }[]>('id', 'sku');
    const menu = await db('mnu_items')
      .withSchema(S)
      .whereIn('sku', [...skus])
      .select<{ id: string; sku: string }[]>('id', 'sku');
    const units = await db('uom_units')
      .withSchema(S)
      .whereIn('code', [...uoms])
      .select<{ id: string; code: string }[]>('id', 'code');
    const invBySku = new Map(inv.map((row) => [row.sku, row.id]));
    const menuBySku = new Map(menu.map((row) => [row.sku, row.id]));
    const uomByCode = new Map(units.map((row) => [row.code, row.id]));
    const existing = await db('rcp_recipes')
      .withSchema(S)
      .whereIn(
        'name',
        parsed.map((recipe) => recipe.name),
      )
      .whereNull('branch_id')
      .select<{ name: string }[]>('name');
    const existingNames = new Set(
      existing.map((row) => row.name.toLowerCase()),
    );
    const issues: RecipeImportIssue[] = [];
    const valid: string[] = [];
    const created: { name: string; recipe_id: string }[] = [];
    const seen = new Set<string>();

    for (const recipe of parsed) {
      const problems: RecipeImportIssue[] = [];
      const add = (code: string, message: string): void => {
        problems.push({ recipe: recipe.name, code, message });
      };
      const yieldQty = safeDecimal(recipe.yield_qty);

      if (seen.has(recipe.name.toLowerCase()))
        add('DUPLICATE_IN_FILE', 'The recipe name appears twice in the file.');
      if (existingNames.has(recipe.name.toLowerCase()))
        add(
          'RECIPE_EXISTS',
          'A recipe with this name already exists; import never updates.',
        );
      if (!yieldQty || yieldQty.lte(0))
        add('INVALID_YIELD', 'yield_qty must be a positive number.');
      if (!uomByCode.has(recipe.yield_uom))
        add('UOM_NOT_FOUND', `Unit ${recipe.yield_uom} was not found.`);

      if (recipe.recipe_type === 'menu') {
        if (!recipe.menu_sku || !menuBySku.has(recipe.menu_sku))
          add('MENU_ITEM_NOT_FOUND', 'menu_sku does not match a menu item.');
      } else if (!recipe.output_sku || !invBySku.has(recipe.output_sku)) {
        add(
          'OUTPUT_ITEM_NOT_FOUND',
          'output_sku does not match an inventory item.',
        );
      }

      for (const ing of recipe.ingredients) {
        const qty = safeDecimal(ing.net_qty);

        if (!invBySku.has(ing.sku))
          add('INGREDIENT_NOT_FOUND', `Ingredient ${ing.sku} was not found.`);
        if (!uomByCode.has(ing.uom))
          add('UOM_NOT_FOUND', `Unit ${ing.uom} was not found.`);
        if (!qty || qty.lte(0))
          add('INVALID_QTY', `net_qty of ${ing.sku} must be positive.`);
      }

      seen.add(recipe.name.toLowerCase());

      if (problems.length > 0) {
        issues.push(...problems);
        continue;
      }

      if (dryRun) {
        valid.push(recipe.name);
        continue;
      }

      try {
        const dto: CreateRecipeDto = {
          recipe_type: recipe.recipe_type,
          name: recipe.name,
          ...(recipe.names && Object.keys(recipe.names).length > 0
            ? { names: recipe.names }
            : {}),
          menu_item_id: recipe.menu_sku
            ? menuBySku.get(recipe.menu_sku)
            : undefined,
          output_item_id: recipe.output_sku
            ? invBySku.get(recipe.output_sku)
            : undefined,
          yield_qty: Number(recipe.yield_qty),
          yield_uom_id: uomByCode.get(recipe.yield_uom) ?? '',
          ingredients: recipe.ingredients.map((ing, index) => ({
            inventory_item_id: invBySku.get(ing.sku) ?? '',
            net_qty: Number(ing.net_qty),
            uom_id: uomByCode.get(ing.uom) ?? '',
            shrinkage_pct: Number(ing.shrinkage_pct),
            is_optional: ing.is_optional,
            sort_order: index,
          })),
        };
        const detail = await this.recipeBook.create(dto, userId);

        created.push({ name: recipe.name, recipe_id: detail.id });
      } catch (error) {
        issues.push({
          recipe: recipe.name,
          code: 'CREATE_FAILED',
          message:
            error instanceof Error
              ? error.message
              : 'The recipe could not be created.',
        });
      }
    }

    return { dry_run: dryRun, total: parsed.length, created, valid, issues };
  }

  /* ------------------------------ parsing ---------------------------- */

  private parseJson(content: string): RecipeIoRecipe[] {
    let data: unknown;

    try {
      data = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch {
      throw new UnprocessableEntityException({
        code: 'IMPORT_INVALID_JSON',
        message: 'The file is not valid JSON.',
      });
    }

    const list: unknown = Array.isArray(data)
      ? data
      : (data as { recipes?: unknown } | null)?.recipes;

    if (!Array.isArray(list)) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_INVALID_JSON',
        message: 'Expected { "recipes": [...] }.',
      });
    }

    return list.map((raw: unknown) => {
      const r = (raw ?? {}) as Record<string, unknown>;
      const ingredients = Array.isArray(r.ingredients)
        ? (r.ingredients as unknown[])
        : [];

      const rawNames = (r.names ?? {}) as Record<string, unknown>;
      const names: Record<string, string> = {};

      for (const [language, value] of Object.entries(rawNames)) {
        if (str(value) !== '') names[language] = str(value);
      }

      return {
        name: str(r.name),
        names: Object.keys(names).length > 0 ? names : undefined,
        recipe_type: r.recipe_type === 'prep' ? 'prep' : 'menu',
        menu_sku: str(r.menu_sku) || null,
        output_sku: str(r.output_sku) || null,
        yield_qty: str(r.yield_qty),
        yield_uom: str(r.yield_uom),
        ingredients: ingredients.map((rawIng) => {
          const i = (rawIng ?? {}) as Record<string, unknown>;

          return {
            sku: str(i.sku),
            net_qty: str(i.net_qty),
            uom: str(i.uom),
            shrinkage_pct: str(i.shrinkage_pct) || '0',
            is_optional:
              i.is_optional === true || str(i.is_optional) === 'true',
          };
        }),
      };
    });
  }

  private parseCsv(content: string): RecipeIoRecipe[] {
    const rows = readCsv(content.replace(/^\uFEFF/, ''));
    const header = (rows[0] ?? []).map((cell) => cell.trim().toLowerCase());

    for (const column of [
      'recipe_name',
      'recipe_type',
      'yield_qty',
      'yield_uom',
    ]) {
      if (!header.includes(column)) {
        throw new UnprocessableEntityException({
          code: 'IMPORT_INVALID_HEADER',
          message: `Column ${column} is missing.`,
        });
      }
    }

    const at = (row: string[], column: string): string =>
      (row[header.indexOf(column)] ?? '').trim();
    const map = new Map<string, RecipeIoRecipe>();

    for (const row of rows.slice(1)) {
      if (row.every((cell) => cell.trim() === '')) continue;

      const name = at(row, 'recipe_name');
      const key = name.toLowerCase();
      let recipe = map.get(key);

      if (!recipe) {
        recipe = {
          name,
          recipe_type: at(row, 'recipe_type') === 'prep' ? 'prep' : 'menu',
          menu_sku: at(row, 'menu_sku') || null,
          output_sku: at(row, 'output_sku') || null,
          yield_qty: at(row, 'yield_qty'),
          yield_uom: at(row, 'yield_uom'),
          ingredients: [],
        };
        map.set(key, recipe);
      }

      const sku = at(row, 'ingredient_sku');

      if (sku !== '') {
        recipe.ingredients.push({
          sku,
          net_qty: at(row, 'net_qty'),
          uom: at(row, 'uom'),
          shrinkage_pct: at(row, 'shrinkage_pct') || '0',
          is_optional: at(row, 'is_optional').toLowerCase() === 'true',
        });
      }
    }

    return [...map.values()];
  }
}

function str(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);

  return '';
}

function safeDecimal(value: string): Decimal | null {
  try {
    const d = new Decimal(value);

    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

function csvCell(value: string): string {
  /* leading = + - @ would be run as a formula by a spreadsheet */
  const safe = /^[=+@]/.test(value) ? `'${value}` : value;

  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;

      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }

  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

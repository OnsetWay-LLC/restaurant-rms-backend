import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { Row } from '../common/rows';
import type {
  ExportColumn,
  ExporterDef,
  ExportSheet,
} from '../export/export.types';

import type { DataEntityDef } from './data-entities';

const APP = 'app';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 20000;

interface RecipeExportRow {
  id: string;
  recipe_type: string;
  name: string;
  names: Record<string, string> | null;
  status: string;
  branch_code: string | null;
  menu_item_sku: string | null;
  output_item_sku: string | null;
  version_id: string | null;
  version_no: number | null;
  version_status: string | null;
  yield_qty: string | null;
  yield_uom_code: string | null;
  expected_yield_pct: string | null;
  total_input_qty: string | null;
  total_output_qty: string | null;
  portion_size: string | null;
  portion_uom_code: string | null;
  portion_tolerance_pct: string | null;
  notes: string | null;
}

interface IngredientRow {
  version_id: string;
  sort_order: number;
  sku: string;
  item_name: string;
  net_qty: string;
  uom_code: string;
  shrinkage_pct: string;
  gross_qty: string;
  base_qty: string;
  is_optional: boolean;
  notes: string | null;
}

function plain(value: string | null): string | null {
  if (value === null) return null;

  try {
    return new Decimal(value).toFixed();
  } catch {
    return value;
  }
}

/*
 * Q2 - the data-io export of recipes. The first sheet has the same headers
 * as the recipes importer (so the file can be imported again) plus an
 * `ingredients` column in the importer format SKU:qty:UNIT:shrinkage;...
 * The second sheet lists every ingredient on its own row (with the item
 * name, gross and base quantity, optional flag and notes). The version
 * exported is the current approved one, else the open draft.
 */
export function buildRecipeExporter(def: DataEntityDef): ExporterDef {
  return {
    key: def.key,
    title: def.title,
    title_ar: def.title_ar,
    module: def.module,
    permission: def.permission_view,
    filters: [
      {
        name: 'branch_id',
        type: 'uuid',
        description: 'One branch (inside your scope).',
      },
      { name: 'recipe_type', type: 'enum', description: 'menu | prep.' },
      {
        name: 'status',
        type: 'enum',
        description: 'draft | active | archived (default: not archived).',
      },
    ],
    load: async (raw, ctx) => {
      const knex: Knex = ctx.get(DatabaseService).getConnection();
      const profile = await knex('restaurant_profile')
        .withSchema(APP)
        .select('menu_languages')
        .first<{ menu_languages: string[] | null } | undefined>();
      const languages =
        profile?.menu_languages && profile.menu_languages.length > 0
          ? profile.menu_languages
          : ['ar'];
      const extraLanguages = languages.slice(1);
      const query = knex('rcp_recipes as r')
        .withSchema(APP)
        .leftJoin('branches as b', 'b.id', 'r.branch_id')
        .leftJoin('mnu_items as m', 'm.id', 'r.menu_item_id')
        .leftJoin('inv_items as o', 'o.id', 'r.output_item_id')
        .leftJoin(
          knex.raw(
            `${APP}.rcp_recipe_versions AS v ON v.id = coalesce(r.current_version_id,
               (SELECT x.id FROM ${APP}.rcp_recipe_versions x
                 WHERE x.recipe_id = r.id AND x.status IN ('draft','pending_approval')
                 ORDER BY x.version_no DESC LIMIT 1))`,
          ),
        )
        .leftJoin('uom_units as yu', 'yu.id', 'v.yield_uom_id')
        .leftJoin('uom_units as pu', 'pu.id', 'v.portion_uom_id');

      applyBranchScope(query, 'r.branch_id', ctx.scope);

      if (raw.branch_id && UUID_RE.test(raw.branch_id))
        void query.where('r.branch_id', raw.branch_id);
      if (raw.recipe_type === 'menu' || raw.recipe_type === 'prep')
        void query.where('r.recipe_type', raw.recipe_type);

      if (
        raw.status === 'draft' ||
        raw.status === 'active' ||
        raw.status === 'archived'
      ) {
        void query.where('r.status', raw.status);
      } else {
        void query.whereNot('r.status', 'archived');
      }

      const found = await query
        .orderBy([{ column: 'r.recipe_type' }, { column: 'r.name' }])
        .limit(MAX_ROWS + 1)
        .select<RecipeExportRow[]>(
          'r.id',
          'r.recipe_type',
          'r.name',
          'r.names',
          'r.status',
          'b.code as branch_code',
          'm.sku as menu_item_sku',
          'o.sku as output_item_sku',
          'v.id as version_id',
          'v.version_no',
          'v.status as version_status',
          knex.raw('v.yield_qty::text AS yield_qty'),
          'yu.code as yield_uom_code',
          knex.raw('v.expected_yield_pct::text AS expected_yield_pct'),
          knex.raw('v.total_input_qty::text AS total_input_qty'),
          knex.raw('v.total_output_qty::text AS total_output_qty'),
          knex.raw('v.portion_size::text AS portion_size'),
          'pu.code as portion_uom_code',
          knex.raw('v.portion_tolerance_pct::text AS portion_tolerance_pct'),
          'v.notes',
        );
      const truncated = found.length > MAX_ROWS;
      const recipes = found.slice(0, MAX_ROWS);
      const versionIds = recipes
        .map((r) => r.version_id)
        .filter((id): id is string => id !== null);
      const lines =
        versionIds.length > 0
          ? await knex('rcp_recipe_ingredients as g')
              .withSchema(APP)
              .join('inv_items as it', 'it.id', 'g.inventory_item_id')
              .join('uom_units as u', 'u.id', 'g.uom_id')
              .whereIn('g.version_id', versionIds)
              .orderBy([{ column: 'g.version_id' }, { column: 'g.sort_order' }])
              .select<IngredientRow[]>(
                'g.version_id',
                'g.sort_order',
                'it.sku',
                'it.name as item_name',
                knex.raw('g.net_qty::text AS net_qty'),
                'u.code as uom_code',
                knex.raw('g.shrinkage_pct::text AS shrinkage_pct'),
                knex.raw('g.gross_qty::text AS gross_qty'),
                knex.raw('g.base_qty::text AS base_qty'),
                'g.is_optional',
                'g.notes',
              )
          : [];
      const byVersion = new Map<string, IngredientRow[]>();

      for (const line of lines) {
        byVersion.set(line.version_id, [
          ...(byVersion.get(line.version_id) ?? []),
          line,
        ]);
      }

      const mainRows: Row[] = [];
      const lineRows: Row[] = [];

      for (const recipe of recipes) {
        const own = recipe.version_id
          ? (byVersion.get(recipe.version_id) ?? [])
          : [];
        const row: Row = {
          recipe_type: recipe.recipe_type,
          name: recipe.name,
          menu_item_sku: recipe.menu_item_sku,
          output_item_sku: recipe.output_item_sku,
          yield_qty: plain(recipe.yield_qty),
          yield_uom_code: recipe.yield_uom_code,
          expected_yield_pct: plain(recipe.expected_yield_pct),
          total_input_qty: plain(recipe.total_input_qty),
          total_output_qty: plain(recipe.total_output_qty),
          portion_size: plain(recipe.portion_size),
          portion_uom_code: recipe.portion_uom_code,
          portion_tolerance_pct: plain(recipe.portion_tolerance_pct),
          notes: recipe.notes,
          ingredients: own
            .map(
              (l) =>
                `${l.sku}:${plain(l.net_qty) ?? ''}:${l.uom_code}:${plain(l.shrinkage_pct) ?? '0'}`,
            )
            .join(';'),
          status: recipe.status,
          version_no: recipe.version_no,
          version_status: recipe.version_status,
          branch_code: recipe.branch_code,
          ingredient_count: own.length,
        };

        for (const language of extraLanguages) {
          row[`name_${language}`] = recipe.names?.[language] ?? null;
        }

        mainRows.push(row);

        for (const line of own) {
          lineRows.push({
            recipe_type: recipe.recipe_type,
            recipe_name: recipe.name,
            branch_code: recipe.branch_code,
            version_no: recipe.version_no,
            line_no: line.sort_order + 1,
            ingredient_sku: line.sku,
            ingredient_name: line.item_name,
            net_qty: plain(line.net_qty),
            uom_code: line.uom_code,
            shrinkage_pct: plain(line.shrinkage_pct),
            gross_qty: plain(line.gross_qty),
            base_qty: plain(line.base_qty),
            is_optional: line.is_optional,
            notes: line.notes,
          });
        }
      }

      const col = (
        key: string,
        ar: string,
        type?: ExportColumn['type'],
        width?: number,
      ): ExportColumn => ({
        key,
        header: key,
        header_ar: ar,
        type,
        width,
      });
      const mainColumns: ExportColumn[] = [
        col('recipe_type', 'النوع'),
        col('name', 'اسم الوصفة', undefined, 28),
        ...extraLanguages.map((language) =>
          col(`name_${language}`, `الاسم (${language})`, undefined, 28),
        ),
        col('menu_item_sku', 'SKU صنف المنيو'),
        col('output_item_sku', 'SKU الصنف الناتج'),
        col('yield_qty', 'كمية الناتج', 'money'),
        col('yield_uom_code', 'وحدة الناتج'),
        col('expected_yield_pct', 'نسبة الناتج المتوقعة', 'money'),
        col('total_input_qty', 'إجمالي المدخلات', 'money'),
        col('total_output_qty', 'إجمالي المخرجات', 'money'),
        col('portion_size', 'حجم الحصة', 'money'),
        col('portion_uom_code', 'وحدة الحصة'),
        col('portion_tolerance_pct', 'تسامح الحصة %', 'money'),
        col('notes', 'ملاحظات', undefined, 30),
        col(
          'ingredients',
          'المكونات (SKU:الكمية:الوحدة:الفاقد)',
          undefined,
          60,
        ),
        col('status', 'الحالة'),
        col('version_no', 'رقم الإصدار', 'integer'),
        col('version_status', 'حالة الإصدار'),
        col('branch_code', 'رمز الفرع'),
        col('ingredient_count', 'عدد المكونات', 'integer'),
      ];
      const lineColumns: ExportColumn[] = [
        col('recipe_type', 'النوع'),
        col('recipe_name', 'اسم الوصفة', undefined, 28),
        col('branch_code', 'رمز الفرع'),
        col('version_no', 'رقم الإصدار', 'integer'),
        col('line_no', 'رقم السطر', 'integer'),
        col('ingredient_sku', 'SKU المكون'),
        col('ingredient_name', 'اسم المكون', undefined, 28),
        col('net_qty', 'الكمية الصافية', 'money'),
        col('uom_code', 'الوحدة'),
        col('shrinkage_pct', 'الفاقد %', 'money'),
        col('gross_qty', 'الكمية الإجمالية', 'money'),
        col('base_qty', 'كمية الوحدة الأساسية', 'money'),
        col('is_optional', 'اختياري', 'boolean'),
        col('notes', 'ملاحظات', undefined, 30),
      ];
      const sheets: ExportSheet[] = [
        {
          name: def.title,
          name_ar: def.title_ar,
          columns: mainColumns,
          rows: mainRows,
        },
        {
          name: 'Ingredients',
          name_ar: 'المكونات',
          columns: lineColumns,
          rows: lineRows,
        },
      ];

      return { truncated, sheets };
    },
  };
}

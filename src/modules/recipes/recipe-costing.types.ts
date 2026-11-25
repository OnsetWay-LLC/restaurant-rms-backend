import type { SalesChannel } from '../menu/menu-config.types';

export type UnitCostSource = 'inventory_average' | 'sub_recipe' | 'missing';

export interface CostLine {
  ingredient_id: string;
  inventory_item_id: string;
  item_name: string;
  is_optional: boolean;
  /* gross quantity in the item base unit */
  base_qty: string;
  base_uom_code: string;
  /* cost of one base unit */
  unit_cost: string;
  unit_cost_source: UnitCostSource;
  line_cost: string;
  /* the prep recipe behind this ingredient (cost tree) */
  sub_recipe: CostBreakdown | null;
}

export interface CostBreakdown {
  recipe_id: string;
  recipe_name: string;
  /* Q2 - name per menu language */
  recipe_names: Record<string, string>;
  recipe_type: 'menu' | 'prep';
  version_id: string;
  version_no: number;
  version_status: string;
  /* the batch the lines make: total_output_qty, else yield_qty */
  output_qty: string;
  output_uom_code: string;
  cost_total: string;
  /* cost of one output unit (one portion for a menu recipe) */
  cost_per_unit: string;
  /* false when an ingredient has no cost yet */
  cost_complete: boolean;
  warnings: string[];
  lines: CostLine[];
}

export type FoodCostLevel = 'ok' | 'warning' | 'critical';

export interface ChannelFoodCost {
  channel: SalesChannel;
  price: string | null;
  food_cost_pct: string | null;
  level: FoodCostLevel | null;
}

export interface RecipeCost extends CostBreakdown {
  /* menu recipes only (FR-RCP-009) */
  food_cost: ChannelFoodCost[] | null;
  thresholds: { warning_pct: string; critical_pct: string };
  /*
   * Costs are in the restaurant currency. A branch copy in a branch with
   * another currency has no food cost % (food_cost null,
   * currency_mismatch true) — no exchange rates in the system.
   */
  currency_code: string;
  currency_mismatch: boolean;
}

/*
 * 3.3 — one row per menu item (GET /recipes/cost-report).
 */
export interface CostReportRow {
  recipe_id: string;
  recipe_name: string;
  recipe_names: Record<string, string>;
  is_branch_copy: boolean;
  menu_item_id: string;
  menu_item_name: string | null;
  cost_per_unit: string;
  cost_complete: boolean;
  /* the item price in the branch and channel (null: open price / none) */
  price: string | null;
  price_source: string | null;
  food_cost_pct: string | null;
  level: FoodCostLevel | null;
  /* costs are in the restaurant currency; price in the branch currency */
  currency_code: string;
  price_currency_code: string;
  currency_mismatch: boolean;
}

export interface CostReport {
  branch_id: string | null;
  channel: SalesChannel;
  thresholds: { warning_pct: string; critical_pct: string };
  rows: CostReportRow[];
}

export interface CostComparison {
  current: RecipeCost | null;
  proposed: RecipeCost | null;
  cost_per_unit_diff: string | null;
  cost_per_unit_diff_pct: string | null;
}

export interface CostSnapshot {
  id: string;
  recipe_id: string;
  version_id: string;
  version_no: number;
  reason: 'approval' | 'manual_recalc';
  cost_total: string;
  cost_per_unit: string;
  cost_complete: boolean;
  computed_by: string | null;
  computed_at: Date;
}

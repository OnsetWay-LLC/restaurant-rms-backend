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

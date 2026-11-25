export type RecipeType = 'menu' | 'prep';
export type RecipeStatus = 'draft' | 'active' | 'archived';
export type VersionStatus =
  'draft' | 'pending_approval' | 'approved' | 'superseded';

/*
 * Q2 - recipe name per menu language ({ ar, en }); `name` is the first
 * language.
 */
export type RecipeNames = Record<string, string>;

export interface Recipe {
  id: string;
  recipe_type: RecipeType;
  name: string;
  names: RecipeNames;
  menu_item_id: string | null;
  output_item_id: string | null;
  branch_id: string | null;
  /* branch copy: the head-office recipe it came from */
  source_recipe_id: string | null;
  status: RecipeStatus;
  current_version_id: string | null;
  /* B-4b — FR-RCP-012 */
  auto_86_enabled: boolean;
  auto_86_updated_by: string | null;
  auto_86_updated_at: Date | null;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface RecipeListRow extends Recipe {
  branch_name: string | null;
  menu_item_name: string | null;
  output_item_name: string | null;
  current_version_no: number | null;
  open_version_no: number | null;
  open_version_status: VersionStatus | null;
  /*
   * 3.2 — branch copy: the head-office version it was copied from, the
   * head office's current one, and true when the head office has a
   * newer approved version (null for head-office recipes / unknown).
   */
  source_version_id: string | null;
  source_version_no: number | null;
  source_current_version_no: number | null;
  source_outdated: boolean | null;
}

export interface RecipeVersion {
  id: string;
  recipe_id: string;
  version_no: number;
  status: VersionStatus;
  yield_qty: string;
  yield_uom_id: string;
  expected_yield_pct: string | null;
  total_input_qty: string | null;
  total_output_qty: string | null;
  actual_yield_pct: string | null;
  /* FR-RCP-011 portion control */
  portion_size: string | null;
  portion_uom_id: string | null;
  portion_tolerance_pct: string;
  notes: string | null;
  rejection_reason: string | null;
  submitted_by: string | null;
  submitted_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface RecipeIngredient {
  id: string;
  version_id: string;
  inventory_item_id: string;
  item_name: string;
  item_sku: string;
  net_qty: string;
  uom_id: string;
  uom_code: string;
  shrinkage_pct: string;
  gross_qty: string;
  base_qty: string;
  base_uom_id: string;
  base_uom_code: string;
  is_optional: boolean;
  sort_order: number;
  notes: string | null;
  /* the ingredient is the product of a prep recipe (a sub-recipe) */
  prep_recipe_id: string | null;
  prep_recipe_name: string | null;
}

export interface IngredientView extends RecipeIngredient {
  warnings: string[];
}

export interface VersionDetail extends RecipeVersion {
  yield_uom_code: string;
  /* Q2 - code of portion_uom_id (null without a portion) */
  portion_uom_code: string | null;
  /* accepted portion range (size ± tolerance), null without a size */
  portion_min: string | null;
  portion_max: string | null;
  ingredients: IngredientView[];
  warnings: string[];
  /* longest chain of recipes from this one down (1 = raw items only) */
  levels: number;
}

/*
 * Q2 - can_approve: the version waits for approval, the viewer holds an
 * approver role (kitchen settings) and did not submit it.
 */
export interface OpenVersionDetail extends VersionDetail {
  can_approve: boolean;
}

export interface RecipeDetail extends RecipeListRow {
  current_version: VersionDetail | null;
  open_version: OpenVersionDetail | null;
}

export interface InventoryItemLite {
  id: string;
  name: string;
  sku: string;
  base_uom_id: string;
  status: string;
}

export interface IngredientOption {
  id: string;
  sku: string;
  name: string;
  base_uom_id: string;
  base_uom_code: string;
  moving_avg_cost: string;
  prep_recipe_id: string | null;
  prep_recipe_name: string | null;
}

/* recipe -> inventory items it uses (current + open version) */
export interface RecipeEdgeRow {
  recipe_id: string;
  recipe_name: string;
  recipe_type: RecipeType;
  status: RecipeStatus;
  branch_id: string | null;
  output_item_id: string | null;
  inventory_item_id: string | null;
}

export interface PendingApprovalRow {
  recipe_id: string;
  recipe_name: string;
  recipe_names: RecipeNames;
  recipe_type: RecipeType;
  branch_id: string | null;
  branch_name: string | null;
  version_id: string;
  version_no: number;
  submitted_by: string | null;
  submitted_by_name: string | null;
  submitted_at: Date | null;
  is_new_recipe: boolean;
}

export interface PendingApprovalView extends PendingApprovalRow {
  can_approve: boolean;
}

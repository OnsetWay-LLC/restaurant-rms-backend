export type Auto86Trigger = 'schedule' | 'manual' | 'production' | 'setting';

export interface MenuRecipeRow {
  id: string;
  name: string;
  /* X1_REMAINING: names per menu language */
  recipe_names: Record<string, string>;
  menu_item_names: Record<string, string>;
  menu_item_id: string;
  branch_id: string | null;
  current_version_id: string;
  auto_86_enabled: boolean;
  auto_86_updated_by: string | null;
  created_by: string | null;
  menu_item_name: string;
  item_status: string;
  item_branch_id: string | null;
  yield_qty: string;
}

export interface MissingIngredient {
  inventory_item_id: string;
  item_name: string;
  base_uom_code: string;
  /* for one portion (one yield unit) */
  required_qty: string;
  on_hand: string;
  shortfall: string;
}

/* one menu item in one branch */
export interface BranchCheck {
  branch_id: string;
  branch_name: string;
  recipe: MenuRecipeRow;
  is_branch_copy: boolean;
  missing: MissingIngredient[];
}

export interface BranchAvailability {
  branch_id: string;
  branch_name: string;
  recipe_id: string;
  is_branch_copy: boolean;
  auto_86_enabled: boolean;
  /* enough stock of every essential ingredient for one portion */
  can_make: boolean;
  missing: MissingIngredient[];
  /* the item is 86'd in this branch (by anyone) */
  suspended: boolean;
  suspended_by_auto: boolean;
  suspension_reason: string | null;
}

export interface AvailabilityLogRow {
  id: string;
  recipe_id: string;
  branch_id: string;
  branch_name: string;
  menu_item_id: string;
  action_taken: 'disabled' | 'enabled';
  suspension_id: string | null;
  ingredient_id: string | null;
  shortfall_qty: string | null;
  missing: MissingIngredient[];
  trigger: Auto86Trigger;
  checked_at: Date;
}

export interface RecipeAvailability {
  recipe_id: string;
  recipe_name: string;
  /* X1_REMAINING: { lang: text } like the menu */
  recipe_names: Record<string, string>;
  menu_item_id: string;
  menu_item_name: string;
  menu_item_names: Record<string, string>;
  auto_86_enabled: boolean;
  auto_86_updated_by: string | null;
  auto_86_updated_at: Date | null;
  interval_minutes: number;
  last_run_at: Date | null;
  branches: BranchAvailability[];
  /* last 10 automatic 86 / back-on-sale events */
  recent_events: AvailabilityLogRow[];
}

export interface Auto86RunResult {
  /* false → another check was running */
  ran: boolean;
  checked: number;
  disabled: number;
  enabled: number;
}

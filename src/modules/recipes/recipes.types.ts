export interface RecipeSettings {
  id: number;
  approver_role_codes: string[];
  food_cost_warning_pct: string;
  food_cost_critical_pct: string;
  substitute_approval_pct: string;
  yield_variance_warning_pts: string;
  /* B-4b — automatic 86 check, every N minutes (set by the owner) */
  auto_86_interval_minutes: number;
  auto_86_last_run_at: Date | null;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface RoleOption {
  code: string;
  name: string;
}

export interface RecipeSettingsView extends RecipeSettings {
  /* Active roles for the approver checkbox list. */
  available_roles: RoleOption[];
}

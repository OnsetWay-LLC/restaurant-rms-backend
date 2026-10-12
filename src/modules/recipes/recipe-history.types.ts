export const RECIPE_EVENT_TYPES = [
  'recipe_created',
  'recipe_archived',
  'branch_copy_created',
  'version_created',
  'version_submitted',
  'version_rejected',
  'version_approved',
  'spec_card_updated',
  'substitute_added',
  'substitute_approved',
  'cost_snapshot',
  'auto_86_setting',
  'auto_86_item',
  'batch_produced',
] as const;

export type RecipeEventType = (typeof RECIPE_EVENT_TYPES)[number];

export interface RecipeEvent {
  event_type: RecipeEventType;
  occurred_at: Date;
  /* null = done by the system (automatic 86) */
  actor_user_id: string | null;
  actor_name: string | null;
  version_id: string | null;
  version_no: number | null;
  details: Record<string, unknown>;
}

export interface RecipeHistory {
  items: RecipeEvent[];
  total: number;
  page: number;
  limit: number;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface IngredientChange {
  inventory_item_id: string;
  item_name: string;
  changes: FieldChange[];
}

export interface IngredientSummary {
  inventory_item_id: string;
  item_name: string;
  net_qty: string;
  uom_code: string;
  shrinkage_pct: string;
  is_optional: boolean;
}

export interface VersionComparison {
  from: { id: string; version_no: number; status: string };
  to: { id: string; version_no: number; status: string };
  /* only fields that changed */
  fields: FieldChange[];
  ingredients: {
    added: IngredientSummary[];
    removed: IngredientSummary[];
    changed: IngredientChange[];
  };
  spec_card: FieldChange[];
}

export interface SpecCardRow {
  id: string;
  version_id: string;
  photo_path: string | null;
  plating_instructions_ar: string | null;
  plating_instructions_en: string | null;
  plating_instructions: Record<string, string>;
  preparation_steps: Record<string, string> | null;
  serving_vessel: string | null;
  prep_time_minutes: number | null;
  cook_time_minutes: number | null;
  updated_by: string | null;
  updated_at: Date;
}

export interface SpecCard {
  recipe_id: string;
  recipe_name: string;
  recipe_names: Record<string, string>;
  version_id: string;
  version_no: number;
  version_status: string;
  /* false → nothing saved yet for this version (fields are null) */
  has_card: boolean;
  photo_url: string | null;
  /* 3.6 — by language; _ar / _en kept for older screens */
  plating_instructions: Record<string, string>;
  plating_instructions_ar: string | null;
  plating_instructions_en: string | null;
  /* A3: how to prepare, by language (one step per line); always present, null when empty */
  preparation_steps: Record<string, string> | null;
  serving_vessel: string | null;
  prep_time_minutes: number | null;
  cook_time_minutes: number | null;
  total_time_minutes: number | null;
  /* from the version (FR-RCP-011), shown on the card */
  yield_qty: string;
  yield_uom_code: string;
  portion_size: string | null;
  portion_uom_code: string | null;
  portion_min: string | null;
  portion_max: string | null;
  updated_by: string | null;
  updated_at: Date | null;
}

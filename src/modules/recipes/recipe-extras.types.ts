export interface ModifierIngredientRow {
  id: string;
  inventory_item_id: string;
  item_name: string;
  direction: 'add' | 'remove';
  net_qty: string;
  uom_id: string;
  uom_code: string;
  shrinkage_pct: string;
  base_qty: string;
  base_uom_code: string;
  moving_avg_cost: string;
}

export interface ModifierIngredientLine extends Omit<
  ModifierIngredientRow,
  'moving_avg_cost'
> {
  unit_cost: string;
  line_cost: string;
  cost_missing: boolean;
}

export interface ModifierIngredients {
  modifier_option_id: string;
  option_name: string;
  group_name: string;
  lines: ModifierIngredientLine[];
  /* stock cost the option adds minus what it saves */
  cost_added: string;
  cost_removed: string;
  net_cost: string;
}

export interface SubstituteRow {
  id: string;
  recipe_id: string;
  original_item_id: string;
  original_item_name: string;
  original_unit_cost: string;
  substitute_item_id: string;
  substitute_item_name: string;
  substitute_unit_cost: string;
  conversion_ratio: string;
  /*
   * 3.4 — only an approved substitute is used; a rejected one stays
   * listed (with the reason) until it is deleted.
   */
  status: 'approved' | 'pending_approval' | 'rejected';
  notes: string | null;
  created_by: string | null;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  rejected_by: string | null;
  rejected_at: Date | null;
  rejection_reason: string | null;
}

export interface SubstituteView extends Omit<
  SubstituteRow,
  'original_unit_cost' | 'substitute_unit_cost'
> {
  /* cost of one base unit of the original vs the substitute amount for it */
  original_cost: string;
  substitute_cost: string;
  cost_delta: string;
  cost_delta_pct: string | null;
  /* usable in availability only when approved */
  usable: boolean;
  /*
   * Q2 - true only when the substitute waits for approval, the viewer holds
   * an approver role and did not add it.
   */
  can_approve: boolean;
}

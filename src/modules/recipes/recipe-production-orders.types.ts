export type OrderStatus = 'planned' | 'in_progress' | 'closed' | 'cancelled';

/* Q2 - how stock is picked: earliest expiry first, or oldest receipt first */
export type PickStrategy = 'fefo' | 'fifo';

export interface VarianceReason {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  category: string;
  requires_batch: boolean;
  gl_mapping_key: string;
  is_active: boolean;
}

export interface OrderRow {
  id: string;
  order_no: string;
  status: OrderStatus;
  source_type: string;
  recipe_id: string;
  recipe_name: string;
  /* Q2 - name per menu language */
  recipe_names: Record<string, string>;
  version_id: string;
  branch_id: string | null;
  warehouse_id: string;
  warehouse_name: string;
  output_item_id: string;
  output_item_name: string;
  station: string | null;
  /* Q2 - strategy taken from the settings when the order started */
  pick_strategy: PickStrategy | null;
  planned_qty: string;
  qty_uom_id: string;
  planned_output_base_qty: string;
  estimated_cost: string;
  notes: string | null;
  production_batch_id: string | null;
  actual_qty: string | null;
  actual_output_base_qty: string | null;
  committed_by: string | null;
  committed_at: Date | null;
  variance_qty: string | null;
  variance_pct: string | null;
  yield_pct: string | null;
  tolerance_pct_snapshot: string | null;
  tolerance_source: string | null;
  within_tolerance: boolean | null;
  variance_reason_id: string | null;
  variance_note: string | null;
  financial_impact: string;
  journal_status: string | null;
  journal_entry_id: string | null;
  closed_by: string | null;
  closed_at: Date | null;
  reopen_count: number;
  cancelled_reason: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface PickLineRow {
  id: string;
  order_id: string;
  inventory_item_id: string;
  item_name: string;
  required_qty: string;
  suggested_batches: SuggestedBatch[];
  status: string;
  picked_qty: string | null;
  picked_by: string | null;
  picked_by_name: string | null;
  picked_at: Date | null;
  /* Q2 - BR-PRD-12: set when picked_by confirmed with the PIN */
  pin_confirmed_at: Date | null;
  override_note: string | null;
  /* X1_REMAINING (BR-PRD-02): batches chosen by hand (null = the suggestion applies) */
  override_batches: OverrideBatch[] | null;
  override_allow_expired: boolean;
  override_by: string | null;
  override_at: Date | null;
}

export interface OverrideBatch {
  batch_id: string;
  batch_no: string;
  expiry_date: string;
  qty: string;
}

export interface SuggestedBatch {
  batch_id: string;
  batch_no: string;
  expiry_date: string;
  qty: string;
}

export interface SpoilageRow {
  id: string;
  order_id: string;
  reason_id: string;
  reason_code: string;
  reason_category: string;
  gl_mapping_key: string;
  inventory_item_id: string;
  item_name: string;
  batch_id: string | null;
  batch_no: string | null;
  supplier_id: string | null;
  supplier_name: string | null;
  qty: string;
  unit_cost: string;
  amount: string;
  notes: string | null;
  created_at: Date;
}

export interface HistoryRow {
  id: string;
  from_status: string | null;
  to_status: string;
  action: string;
  reason: string | null;
  actor_id: string | null;
  created_at: Date;
}

export interface LinkedTransfer {
  transfer_id: string;
  transfer_number: string;
  status: string;
  destination_warehouse_id: string;
  linked_at: Date;
}

export interface ReworkRow {
  id: string;
  rework_no: string;
  order_id: string | null;
  branch_id: string | null;
  warehouse_id: string;
  source_item_id: string;
  source_item_name: string;
  target_item_id: string;
  target_item_name: string;
  source_qty: string;
  target_qty: string;
  expiry_date: string;
  location_id: string | null;
  value_amount: string;
  threshold_snapshot: string;
  status: string;
  reason: string;
  requested_by: string | null;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
}

export interface ToleranceRow {
  id: string;
  scope_type: string;
  scope_ref: string | null;
  category_key: string | null;
  tolerance_pct: string;
  is_active: boolean;
}

export interface ResolvedTolerance {
  tolerance_pct: string;
  source: 'recipe' | 'category' | 'branch' | 'tenant' | 'system';
}

export interface OrderDetail extends OrderRow {
  currency_code: string;
  pick_lines: PickLineRow[];
  spoilage: SpoilageRow[];
  history: HistoryRow[];
  transfers: LinkedTransfer[];
  reworks: ReworkRow[];
  /* applied rework value (BR-PRD-10) */
  rework_recovered: string;
  /* financial_impact - rework_recovered, never below zero */
  net_financial_impact: string;
  warnings: string[];
}

export interface OrderList {
  items: OrderRow[];
  total: number;
  page: number;
  limit: number;
}

export interface YieldTrendRow {
  group_key: string;
  group_name: string;
  period: string;
  orders: number;
  avg_yield_pct: string;
  avg_variance_pct: string;
  out_of_tolerance: number;
  financial_impact: string;
}

export interface ProductionSettings {
  branch_id: string | null;
  rework_approval_threshold: string;
  /* Q2 - null = inherit (restaurant row, then the default fefo) */
  pick_strategy: PickStrategy | null;
  /* Q2 - null = inherit (restaurant row, then the default true) */
  require_pick_pin: boolean | null;
  /*
   * Q2 - the restaurant (or branch) tolerance in %, 0 or more; null = not
   * set, the system default applies.
   */
  default_tolerance_pct: string | null;
  effective_pick_strategy: PickStrategy;
  effective_require_pick_pin: boolean;
  effective_tolerance_pct: string;
}

export interface EffectiveProductionSettings {
  pick_strategy: PickStrategy;
  require_pick_pin: boolean;
}

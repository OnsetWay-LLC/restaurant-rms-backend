export interface ProductionWarehouse {
  id: string;
  name: string;
  branch_id: string | null;
  status: string;
}

export interface ProductionBatchRow {
  id: string;
  production_no: string;
  recipe_id: string;
  recipe_name: string;
  /* Q2 - name per menu language */
  recipe_names: Record<string, string>;
  version_id: string;
  version_no: number;
  branch_id: string | null;
  branch_name: string | null;
  warehouse_id: string;
  warehouse_name: string;
  output_item_id: string;
  output_item_name: string;
  output_item_sku: string;
  planned_qty: string;
  actual_qty: string;
  qty_uom_id: string;
  qty_uom_code: string;
  output_base_qty: string;
  base_uom_code: string;
  yield_pct: string;
  total_cost: string;
  unit_cost: string;
  cost_complete: boolean;
  inv_batch_id: string | null;
  location_id: string | null;
  expiry_date: string;
  notes: string | null;
  produced_by: string | null;
  produced_at: Date;
  /*
   * 3.5 — a reversed batch (ingredients back in stock, product out).
   */
  reversed_at: Date | null;
  reversed_by: string | null;
  reverse_reason: string | null;
}

export interface ProductionLineRow {
  id: string;
  inventory_item_id: string;
  item_name: string;
  item_sku: string;
  base_qty: string;
  base_uom_code: string;
  total_cost: string;
}

export interface ProductionDetail extends ProductionBatchRow {
  /* costs are in the restaurant currency */
  currency_code: string;
  lines: ProductionLineRow[];
  /* YIELD_VARIANCE, COST_MISSING — returned with the response only */
  warnings: string[];
}

export interface ProductionList {
  items: ProductionBatchRow[];
  total: number;
  page: number;
  limit: number;
}

export interface PreviewLine {
  inventory_item_id: string;
  item_name: string;
  item_sku: string;
  is_optional: boolean;
  required_qty: string;
  base_uom_code: string;
  on_hand: string;
  shortage: string;
  unit_cost: string;
  estimated_cost: string;
  cost_missing: boolean;
}

export interface ProductionPreview {
  recipe_id: string;
  recipe_name: string;
  recipe_names: Record<string, string>;
  /* the branch copy when the warehouse branch has one */
  is_branch_copy: boolean;
  version_id: string;
  version_no: number;
  output_item_id: string;
  output_item_name: string;
  planned_qty: string;
  qty_uom_id: string;
  qty_uom_code: string;
  output_base_qty: string;
  base_uom_code: string;
  lines: PreviewLine[];
  estimated_cost: string;
  estimated_unit_cost: string;
  can_produce: boolean;
}

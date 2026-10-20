export interface WarehouseLocation {
  id: string;
  warehouse_id: string;
  code: string;
  name: string;
  is_active: boolean;
  archived_at: Date | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

/*
 * Shelf with its current stock (sum of all items, base units).
 */
export interface WarehouseLocationView extends WarehouseLocation {
  qty_on_hand: string;
}

export interface LocationWarehouseRow {
  id: string;
  code: string;
  name: string;
  branch_id: string | null;
  is_system: boolean;
}

export interface ItemDefaultLocationView {
  item_id: string;
  warehouse_id: string;
  warehouse_code: string;
  warehouse_name: string;
  branch_id: string | null;
  location_id: string;
  location_code: string;
  location_name: string;
}

/*
 * GET /inventory/location-balances — stock per item / shelf / batch.
 * location_id NULL = stock from before shelves ("unassigned").
 */
export interface LocationBalanceRow {
  warehouse_id: string;
  location_id: string | null;
  location_code: string | null;
  location_name: string | null;
  item_id: string;
  item_sku: string;
  item_name: string;
  batch_id: string | null;
  batch_no: string | null;
  expiry_date: string | null;
  qty_on_hand: string;
}

export interface LocationBalanceFilters {
  warehouse_id: string;
  location_id?: string;
  unassigned?: boolean;
  item_id?: string;
  include_zero?: boolean;
}

export interface SumRow {
  qty: string | null;
}

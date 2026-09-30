export type InventoryCostingMethod = 'fifo' | 'weighted_average';

export type InventoryItemStatus = 'active' | 'archived';

export interface InventoryItem {
  id: string;

  branch_id: string | null;

  sku: string;
  name: string;

  base_uom_id: string;

  requires_batch_tracking: boolean;

  costing_method: InventoryCostingMethod;

  moving_avg_cost: string;

  reorder_level: string | null;
  reorder_qty: string | null;
  reorder_uom_id: string | null;

  status: InventoryItemStatus;

  created_at: Date;
  updated_at: Date;
}

export interface CreateInventoryItemRecord {
  id: string;

  branch_id: string | null;

  sku: string;
  name: string;

  base_uom_id: string;

  requires_batch_tracking: boolean;

  costing_method: InventoryCostingMethod;

  moving_avg_cost: number;

  reorder_level: number | null;
  reorder_qty: number | null;
  reorder_uom_id: string | null;

  status: InventoryItemStatus;
}

/*
 * PATCH /inventory/items/:id — only the fields that are
 * safe to change after creation.
 */
export interface UpdateInventoryItemRecord {
  sku?: string;
  name?: string;
  status?: InventoryItemStatus;
}

export interface InventoryItemListFilters {
  search?: string;
  status?: InventoryItemStatus;
  branch_id?: string;
  limit: number;
  offset: number;
}

export interface InventoryItemListResult {
  items: InventoryItem[];
  total: number;
  page: number;
  limit: number;
}

export interface InventoryItemCountRow {
  count: string;
}

export interface InventoryItemStockRow {
  qty: string | null;
}

import type { DataScope } from '../../../auth/authorization/data-scope';

export type InventoryCostingMethod = 'fifo' | 'weighted_average';

export type InventoryItemStatus = 'active' | 'archived';

export interface InventoryItem {
  id: string;

  branch_id: string | null;

  sku: string;
  name: string;

  base_uom_id: string;

  requires_batch_tracking: boolean;

  /*
   * Project decision: negative stock needs this AND the restaurant
   * setting (inv_settings.allow_negative_stock).
   */
  allow_negative_stock: boolean;

  costing_method: InventoryCostingMethod;

  /* ACC-ENT: stock / cost accounts (food · beverage · packaging); NULL = food */
  accounting_class: string | null;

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

  allow_negative_stock: boolean;

  costing_method: InventoryCostingMethod;

  accounting_class: string | null;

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
  allow_negative_stock?: boolean;
  costing_method?: InventoryCostingMethod;
  accounting_class?: string | null;
}

export interface InventoryItemListFilters {
  search?: string;
  status?: InventoryItemStatus;
  branch_id?: string;
  /*
   * Branch users see restaurant-wide items + items of their branches.
   */
  scope?: DataScope;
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

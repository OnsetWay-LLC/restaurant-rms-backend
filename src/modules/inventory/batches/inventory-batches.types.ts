import type { DataScope } from '../../../auth/authorization/data-scope';

import type { BatchStatus } from './batch-status';

/*
 * app.inv_batches (FR-INV-003).
 */
export interface InventoryBatch {
  id: string;
  item_id: string;

  batch_no: string;
  supplier_batch_ref: string | null;

  /*
   * YYYY-MM-DD (DATE is returned as text).
   */
  expiry_date: string;
  received_at: Date;

  qty_received: string;
  unit_cost: string | null;

  source_type: string;

  is_blocked: boolean;
  blocked_reason: string | null;
  blocked_at: Date | null;
  blocked_by: string | null;

  created_at: Date;
  created_by: string | null;
}

export interface CreateInventoryBatchRecord {
  item_id: string;
  batch_no: string;
  supplier_batch_ref: string | null;
  expiry_date: string;
  qty_received: string;
  unit_cost: string | null;
  source_type: string;
  created_by: string | null;
}

/*
 * One row per (batch, warehouse) — GET /inventory/batches.
 */
export interface BatchWarehouseRow {
  batch_id: string;
  item_id: string;
  sku: string;
  item_name: string;
  base_uom_id: string;

  batch_no: string;
  supplier_batch_ref: string | null;
  expiry_date: string;
  received_at: Date;
  qty_received: string;

  is_blocked: boolean;
  blocked_reason: string | null;

  warehouse_id: string;
  branch_id: string | null;

  qty_on_hand: string;
  days_to_expiry: number;
  status: BatchStatus;
}

export interface BatchListFilters {
  item_id?: string;
  warehouse_id?: string;
  branch_id?: string;
  status?: BatchStatus;
  expiring_within_days?: number;
  include_depleted: boolean;
  scope: DataScope;
  today: string;
  near_expiry_days: number;
  limit: number;
  offset: number;
}

export interface BatchListResult {
  items: BatchWarehouseRow[];
  total: number;
  page: number;
  limit: number;
  today: string;
  near_expiry_alert_days: number;
}

export interface BatchWarehouseBalance {
  warehouse_id: string;
  branch_id: string | null;
  qty_on_hand: string;
}

export interface BatchDetail extends InventoryBatch {
  sku: string;
  item_name: string;
  base_uom_id: string;

  qty_on_hand: string;
  days_to_expiry: number;
  status: BatchStatus;

  warehouses: BatchWarehouseBalance[];

  /* Where the batch came from (first incoming movement). */
  receive_kind: 'opening' | 'supplier' | 'transfer' | 'adjustment' | null;
  supplier_id: string | null;
  supplier_name: string | null;
}

export interface BatchItemRow {
  id: string;
  sku: string;
  item_name: string;
  base_uom_id: string;
}

export interface BatchCountRow {
  count: string;
}

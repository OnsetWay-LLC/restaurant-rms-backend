import type { DataScope } from '../../../auth/authorization/data-scope';

/*
 * FR-INV-001 — movement types (SRS enum).
 */
export type StockMovementType =
  'receive' | 'issue' | 'transfer' | 'adjustment' | 'waste' | 'count';

/*
 * Phase 1: types accepted by POST /inventory/movements.
 * transfer (FR-INV-008) and count (FR-INV-007) have their own flows.
 */
export const CREATABLE_MOVEMENT_TYPES = [
  'receive',
  'issue',
  'adjustment',
  'waste',
] as const;

export type CreatableStockMovementType =
  (typeof CREATABLE_MOVEMENT_TYPES)[number];

export const STOCK_MOVEMENT_TYPES: StockMovementType[] = [
  'receive',
  'issue',
  'transfer',
  'adjustment',
  'waste',
  'count',
];

export interface StockMovement {
  id: string;

  branch_id: string | null;
  warehouse_id: string;
  item_id: string;

  movement_type: StockMovementType;

  qty_entered: string;
  uom_entered_id: string;
  qty_signed: string;

  unit_cost: string | null;
  total_cost: string | null;

  transfer_group_id: string | null;
  reversed_movement_id: string | null;

  source_type: string;
  source_ref_id: string | null;
  external_document_ref: string | null;

  client_generated_id: string | null;
  local_seq: number | null;

  approved_by: string | null;

  server_received_at: Date;
  client_occurred_at: Date | null;

  created_at: Date;
  created_by: string | null;
}

export interface CreateStockMovementRecord {
  branch_id: string | null;
  warehouse_id: string;
  item_id: string;

  movement_type: StockMovementType;

  qty_entered: string;
  uom_entered_id: string;
  qty_signed: string;

  reversed_movement_id: string | null;

  source_type: string;
  source_ref_id: string | null;

  client_generated_id: string;

  created_by: string | null;
}

export interface StockMovementListFilters {
  item_id?: string;
  warehouse_id?: string;
  branch_id?: string;
  movement_type?: StockMovementType;
  from?: Date;
  to?: Date;
  scope: DataScope;
  limit: number;
  offset: number;
}

export interface StockMovementListResult {
  items: StockMovement[];
  total: number;
  page: number;
  limit: number;
}

export interface StockBalanceFilters {
  item_id?: string;
  branch_id?: string;
  warehouse_id?: string;
  scope: DataScope;
  limit: number;
  offset: number;
}

export interface StockBalanceRow {
  item_id: string;
  sku: string;
  item_name: string;
  base_uom_id: string;
  warehouse_id: string;
  branch_id: string | null;
  qty_on_hand: string;
}

export interface StockBalanceListResult {
  items: StockBalanceRow[];
  total: number;
  page: number;
  limit: number;
}

export interface ItemWarehouseBalance {
  warehouse_id: string;
  branch_id: string | null;
  qty_on_hand: string;
}

export interface ItemBalanceResult {
  item_id: string;
  base_uom_id: string;
  qty_on_hand: string;
  warehouses: ItemWarehouseBalance[];
}

/*
 * Row locked FOR UPDATE while posting a movement.
 */
export interface LockedItemRow {
  id: string;
  base_uom_id: string;
  status: 'active' | 'archived';
}

export interface MovementWarehouseRow {
  id: string;
  branch_id: string | null;
  status: 'active' | 'frozen';
}

import type { DataScope } from '../../../auth/authorization/data-scope';

/*
 * FR-INV-001 — movement types (SRS enum).
 */
export type StockMovementType =
  | 'receive'
  | 'issue'
  | 'transfer'
  | 'adjustment'
  | 'waste'
  | 'count'
  | 'production'
  /* a return to the supplier; posted by the purchase return only */
  | 'supplier_return';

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
  /*
   * RCP B-4 — prep batch production (ingredients out, prepared product
   * in). Posted by the recipes module only.
   */
  'production',
  'supplier_return',
];

export type ReceiveKind = 'opening' | 'supplier' | 'transfer' | 'adjustment';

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

  /*
   * FR-INV-003 — batch of this row (NULL = legacy / unbatched stock).
   */
  batch_id: string | null;

  /*
   * All rows created by one API request share this id.
   */
  movement_group_id: string | null;

  reason: string | null;

  transfer_group_id: string | null;
  reversed_movement_id: string | null;

  source_type: string;
  source_ref_id: string | null;
  external_document_ref: string | null;

  /*
   * Phase 3d — supplier of a receipt.
   */
  supplier_id: string | null;

  /*
   * Read-only, added to the list: where the stock came from
   * (opening | supplier | transfer | adjustment) and the supplier name.
   */
  receive_kind?: ReceiveKind | null;
  supplier_name?: string | null;

  /*
   * WHS — shelf (NULL = stock from before shelves, "unassigned").
   */
  location_id: string | null;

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

  /*
   * FR-INV-006 / BR-INV-09 — frozen at posting time.
   */
  unit_cost: string;
  total_cost: string;

  batch_id: string | null;
  movement_group_id: string;
  reason: string | null;

  reversed_movement_id: string | null;

  source_type: string;
  source_ref_id: string | null;

  /*
   * Only the first row of a group carries the Idempotency-Key.
   */
  client_generated_id: string | null;

  created_by: string | null;

  supplier_id: string | null;
  location_id: string | null;
  transfer_group_id?: string | null;
}

/*
 * POST /inventory/movements response (FR-INV-004: one request may
 * be split over several batches by FEFO).
 */
export interface MovementAllocation {
  movement_id: string;
  location_id: string | null;
  batch_id: string | null;
  batch_no: string | null;
  expiry_date: string | null;
  qty_signed: string;
}

export interface MovementPostingResult {
  movement_group_id: string | null;
  movement_type: StockMovementType;
  item_id: string;
  warehouse_id: string;
  branch_id: string | null;
  qty_signed_total: string;
  allocations: MovementAllocation[];
  movements: StockMovement[];

  /*
   * Phase 3d — the automatic journal entry (null when accounting is not
   * set up yet, or the movement has no value).
   */
  journal_entry: { id: string; entry_number: string } | null;
}

export interface MovementSupplierRow {
  id: string;
  status: 'active' | 'inactive' | 'blacklisted';
  blacklist_reason: string | null;
}

/*
 * Remaining quantity of one batch in one warehouse.
 */
export interface BatchRemainingRow {
  batch_id: string;
  location_id: string | null;
  batch_no: string;
  expiry_date: string;
  received_at: Date;
  is_blocked: boolean;
  qty: string;
}

export interface MovementBatchRow {
  id: string;
  item_id: string;
  batch_no: string;
  expiry_date: string;
  is_blocked: boolean;
  unit_cost: string | null;
}

export interface BatchCostRow {
  id: string;
  unit_cost: string | null;
}

/*
 * FR-INV-006 — GET /inventory/items/:id/valuation
 */
export interface ValuationLayer {
  batch_id: string;
  batch_no: string;
  expiry_date: string;
  unit_cost: string | null;
  qty_on_hand: string;
  value: string;
}

export interface ItemValuationResult {
  item_id: string;
  costing_method: 'fifo' | 'weighted_average';
  moving_avg_cost: string;
  qty_on_hand: string;
  total_value: string;
  layers: ValuationLayer[];
  unbatched_qty: string;
}

export interface ValuationLayerRow {
  batch_id: string;
  batch_no: string;
  expiry_date: string;
  unit_cost: string | null;
  qty_on_hand: string;
}

export interface AllowNegativeSettingRow {
  id: number;
  allow_negative_stock: boolean;
}

export interface StockMovementListFilters {
  item_id?: string;
  batch_id?: string;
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
  allow_negative_stock: boolean;
  costing_method: 'fifo' | 'weighted_average';
  moving_avg_cost: string;
}

export interface MovementWarehouseRow {
  id: string;
  branch_id: string | null;
  is_system: boolean;
  status: 'active' | 'frozen';
  archived_at: Date | null;
}

/*
 * Pending_Changes E1 — a warehouse that holds the item.
 */
export interface ItemStockWarehouse {
  warehouse_id: string;
  code: string;
  name: string;
  warehouse_type: string;
  branch_id: string | null;
  branch_name: string | null;
  status: string;
  qty_on_hand: string;
}

/*
 * WHS — undefined = every shelf, null = "unassigned" stock only,
 * string = that shelf only.
 */
export type LocationFilter = string | null | undefined;

export interface MovementLocationRow {
  id: string;
  warehouse_id: string;
  is_active: boolean;
}

export interface DefaultLocationRow {
  item_id: string;
  warehouse_id: string;
  location_id: string;
}

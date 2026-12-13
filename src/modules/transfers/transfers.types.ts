import type { DocumentApprovalState } from '../approvals/approvals.types';

export const TRANSFER_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'in_transit',
  'received',
  'closed',
  'cancelled',
  'reversed',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export type VoucherType = 'TRQ' | 'GIV' | 'GRV' | 'RTV' | 'WOF' | 'REV';

/*
 * BR-TRF-09 — classified reasons.
 */
export const REJECTION_REASONS = [
  'damaged',
  'expired',
  'wrong_item',
  'quality',
  'excess',
  'other',
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export const VARIANCE_TYPES = [
  'damage',
  'theft',
  'count_error',
  'expiry',
  'lost',
  'other',
] as const;
export type VarianceType = (typeof VARIANCE_TYPES)[number];

/*
 * Movement source types of the transfer vouchers.
 */
export const TRF_SOURCE = {
  issue: 'trf_issue',
  receipt: 'trf_receipt',
  return: 'trf_return',
  writeOff: 'trf_writeoff',
  reversal: 'trf_reversal',
} as const;

export interface Transfer {
  id: string;
  transfer_number: string;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  status: TransferStatus;
  notes: string | null;
  template_id: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  approved_at: Date | null;
  approved_by: string | null;
  rejected_at: Date | null;
  rejected_by: string | null;
  rejection_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  issued_at: Date | null;
  issued_by: string | null;
  received_at: Date | null;
  closed_at: Date | null;
  closed_by: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  carrier_name: string | null;
  vehicle_no: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  tracking_ref: string | null;
  expected_arrival_at: Date | null;
  shipment_notes: string | null;

  /*
   * W4 — snapshot taken at submit (FR-TRF-004 / 005): the value that
   * picks the approval tiers, and the roles of the mandatory
   * parent-branch level (null = not required).
   */
  estimated_value?: string | null;
  parent_approval_roles?: string[] | null;
}

export interface TransferView extends Transfer {
  source_warehouse_code: string;
  source_warehouse_name: string;
  destination_warehouse_code: string;
  destination_warehouse_name: string;
  lines_count: number;
}

export interface TransferLine {
  id: string;
  transfer_id: string;
  line_no: number;
  item_id: string;
  qty_entered: string;
  uom_entered_id: string;
  requested_qty: string;
  batch_id: string | null;
  from_location_id: string | null;
  notes: string | null;
  reserved_qty: string;
  issued_qty: string;
  short_reason: string | null;
  received_qty: string;
  rejected_qty: string;
  rejection_reason: string | null;
  returned_qty: string;
  written_off_qty: string;
}

export interface TransferLineView extends TransferLine {
  item_sku: string;
  item_name: string;
  base_uom_id: string;
  /* A9: unit codes/names so the screen does not show "base unit" */
  base_uom_code: string | null;
  base_uom_name: string | null;
  uom_entered_code: string | null;
  uom_entered_name: string | null;
  batch_no: string | null;
  from_location_code: string | null;

  /*
   * Computed (reconciliation).
   */
  in_transit_qty: string;
  rejected_pending_qty: string;
  awaiting_receipt_qty: string;
}

export interface Voucher {
  id: string;
  transfer_id: string;
  voucher_type: Exclude<VoucherType, 'TRQ'>;
  voucher_number: string;
  branch_id: string | null;
  notes: string | null;
  created_at: Date;
  created_by: string | null;
}

export interface VoucherLine {
  id: string;
  voucher_id: string;
  transfer_line_id: string;
  batch_id: string | null;
  location_id: string | null;
  qty: string;
  unit_cost: string | null;
  movement_group_id: string | null;
  variance_type: string | null;
  notes: string | null;
}

export interface VoucherLineView extends VoucherLine {
  item_id: string;
  item_sku: string;
  item_name: string;
  batch_no: string | null;
  location_code: string | null;
}

export interface VoucherView extends Voucher {
  lines: VoucherLineView[];
  journal_entries: { id: string; entry_number: string }[];
}

export interface TransferEvent {
  id: string;
  transfer_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  voucher_id: string | null;
  notes: string | null;
  created_at: Date;
  created_by: string | null;
}

export interface TransferDetail extends TransferView {
  lines: TransferLineView[];
  vouchers: Voucher[];
  events: TransferEvent[];
  /* APR — levels, who signed, the full signature history */
  approval: DocumentApprovalState;
}

export interface TransferListResult {
  items: TransferView[];
  total: number;
  page: number;
  limit: number;
}

export interface TransferListFilters {
  status?: TransferStatus;
  source_warehouse_id?: string;
  destination_warehouse_id?: string;
  branch_id?: string;
  search?: string;
  overdue_only?: boolean;
  created_by?: string;
  limit: number;
  offset: number;
}

/*
 * GET /transfers/source-stock — one item the source can send.
 */
export interface SourceStockItem {
  item_id: string;
  sku: string;
  name: string;
  base_uom_id: string;
  base_uom_code: string;
  base_uom_name: string;
  /* usable stock (no blocked / expired batch) − open transfer reservations */
  qty_available: string;
}

export interface TrfWarehouseRow {
  id: string;
  code: string;
  name: string;
  branch_id: string | null;
  status: string;
  is_system: boolean;
  storage_kind: string;
  archived_at: Date | null;
}

export interface TrfItemRow {
  id: string;
  status: string;
  base_uom_id: string;
}

export interface TrfBatchRow {
  id: string;
  item_id: string;
}

export interface TrfLocationRow {
  id: string;
  warehouse_id: string;
  is_active: boolean;
}

/*
 * What is left in transit of one line, per batch (FEFO order).
 */
export interface TransitPartRow {
  batch_id: string | null;
  qty: string;
}

export interface TemplateLine {
  item_id: string;
  qty: number;
  uom_id: string;
}

export interface TransferTemplate {
  id: string;
  name: string;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  lines: TemplateLine[];
  notes: string | null;
  is_active: boolean;
  created_at: Date;
  created_by: string | null;
  deleted_at: Date | null;
  deleted_by: string | null;
}

export interface InTransitRow {
  transfer_id: string;
  transfer_number: string;
  status: TransferStatus;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  issued_at: Date | null;
  expected_arrival_at: Date | null;
  transfer_line_id: string;
  item_id: string;
  item_sku: string;
  item_name: string;
  batch_id: string | null;
  batch_no: string | null;
  qty: string;
  value: string;
}

export interface BatchTraceRow {
  transfer_id: string;
  transfer_number: string;
  transfer_status: TransferStatus;
  voucher_id: string;
  voucher_type: string;
  voucher_number: string;
  voucher_created_at: Date;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  item_id: string;
  batch_id: string;
  qty: string;
  location_id: string | null;
  variance_type: string | null;
}

export interface ControlTowerSummary {
  status: TransferStatus;
  count: number;
}

export interface PerformanceMetrics {
  date_from: string | null;
  date_to: string | null;
  branch_id: string | null;
  transfers_total: number;
  by_status: ControlTowerSummary[];
  avg_approval_hours: string | null;
  avg_transit_hours: string | null;
  avg_cycle_hours: string | null;
  requested_qty: string;
  issued_qty: string;
  received_qty: string;
  returned_qty: string;
  written_off_qty: string;
  fill_rate: string | null;
  receipt_accuracy: string | null;
}

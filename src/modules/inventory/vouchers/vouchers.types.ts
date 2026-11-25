import type { DocumentApprovalState } from '../../approvals/approvals.types';

export const VOUCHER_DIRECTIONS = ['in', 'out'] as const;
export type VoucherDirection = (typeof VOUCHER_DIRECTIONS)[number];

export const OUT_EFFECTS = ['issue', 'waste', 'adjustment'] as const;
export const IN_EFFECTS = ['purchase', 'opening', 'adjustment'] as const;
export const BASE_EFFECTS = [
  'issue',
  'waste',
  'adjustment',
  'purchase',
  'opening',
] as const;
export type BaseEffect = (typeof BASE_EFFECTS)[number];

export const VOUCHER_STATUSES = [
  'draft',
  'pending_approval',
  'posted',
  'cancelled',
  'reversed',
] as const;
export type VoucherStatus = (typeof VOUCHER_STATUSES)[number];

export interface VoucherType {
  id: string;
  code: string;
  name: string;
  direction: VoucherDirection;
  base_effect: BaseEffect;
  is_system: boolean;
  is_active: boolean;
  sort_order: number;

  /*
   * Checklist item #2 (2026-10-26) — this type's own numbering
   * prefix (e.g. "KIT"), set from setup. null → falls back to the
   * direction prefix (IN / OUT).
   */
  number_prefix: string | null;

  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface InventoryVoucher {
  id: string;
  voucher_number: string;
  direction: VoucherDirection;
  voucher_type_id: string;
  warehouse_id: string;
  branch_id: string | null;
  supplier_id: string | null;
  reference_no: string | null;
  notes: string | null;
  status: VoucherStatus;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  rejected_at: Date | null;
  rejected_by: string | null;
  rejection_reason: string | null;
  reverse_reason: string | null;

  /* made by the system from a direct stock movement */
  is_automatic: boolean;
}

export interface InventoryVoucherView extends InventoryVoucher {
  voucher_type_code: string;
  voucher_type_name: string;
  base_effect: BaseEffect;
  warehouse_code: string;
  warehouse_name: string;
  supplier_name: string | null;
  lines_count: number;
  total_cost: string | null;
}

export interface InventoryVoucherLine {
  id: string;
  voucher_id: string;
  line_no: number;
  item_id: string;
  qty: string;
  uom_id: string;
  location_id: string | null;
  batch_id: string | null;
  batch_no: string | null;
  expiry_date: string | null;
  unit_cost: string | null;
  notes: string | null;
  movement_group_id: string | null;
  total_cost: string | null;
}

export interface InventoryVoucherLineView extends InventoryVoucherLine {
  item_sku: string;
  item_name: string;
  location_code: string | null;
  existing_batch_no: string | null;
  journal_entry: { id: string; entry_number: string } | null;
}

export interface InventoryVoucherDetail extends InventoryVoucherView {
  lines: InventoryVoucherLineView[];
  /* APR — levels, who signed, the full signature history */
  approval: DocumentApprovalState;
}

export interface VoucherListFilters {
  direction?: VoucherDirection;
  status?: VoucherStatus;
  voucher_type_id?: string;
  warehouse_id?: string;
  search?: string;
  date_from?: string;
  date_to?: string;
  limit: number;
  offset: number;
}

export interface VoucherListResult {
  items: InventoryVoucherView[];
  total: number;
  page: number;
  limit: number;
}

export interface VoucherWarehouseRow {
  id: string;
  branch_id: string | null;
  status: string;
  is_system: boolean;
}

export interface VoucherLocationRow {
  id: string;
  warehouse_id: string;
}

export interface VoucherItemRow {
  id: string;
  status: string;
}

export interface VoucherBatchRow {
  id: string;
  item_id: string;
}

export interface VoucherSupplierRow {
  id: string;
  status: string;
}

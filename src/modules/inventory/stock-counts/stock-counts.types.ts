import type { DocumentApprovalState } from '../../approvals/approvals.types';

export const COUNT_TYPES = ['full', 'spot'] as const;
export type CountType = (typeof COUNT_TYPES)[number];

export const COUNT_STATUSES = [
  'open',
  'pending_approval',
  'posted',
  'cancelled',
  'reversed',
] as const;
export type CountStatus = (typeof COUNT_STATUSES)[number];

export interface StockCount {
  id: string;
  count_number: string;
  warehouse_id: string;
  branch_id: string | null;
  count_type: CountType;
  location_id: string | null;
  status: CountStatus;
  froze_warehouse: boolean;
  notes: string | null;
  total_variance_value: string | null;
  created_at: Date;
  created_by: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  rejected_at: Date | null;
  rejected_by: string | null;
  rejection_reason: string | null;
}

export interface StockCountView extends StockCount {
  warehouse_code: string;
  warehouse_name: string;
  location_code: string | null;
  lines_total: number;
  lines_counted: number;
}

export interface StockCountLine {
  id: string;
  count_id: string;
  item_id: string;
  location_id: string | null;
  batch_id: string | null;
  expected_qty: string;
  counted_qty: string | null;
  variance_qty: string | null;
  variance_value: string | null;
  counted_at: Date | null;
  counted_by: string | null;
  adjustment_group_id: string | null;
}

export interface StockCountLineView extends StockCountLine {
  item_sku: string;
  item_name: string;
  base_uom_id: string;
  location_code: string | null;
  location_name: string | null;
  batch_no: string | null;
  expiry_date: string | null;
}

export interface StockCountDetail extends StockCountView {
  lines: StockCountLineView[];
  /* APR — levels, who signed, the full signature history */
  approval: DocumentApprovalState;
}

export interface CountWarehouseRow {
  id: string;
  code: string;
  name: string;
  branch_id: string | null;
  status: string;
  is_system: boolean;
}

export interface CountLocationRow {
  id: string;
  warehouse_id: string;
  is_active: boolean;
}

export interface CountItemRow {
  id: string;
  status: string;
}

export interface CountBatchRow {
  id: string;
  item_id: string;
}

/*
 * Book quantity per item + shelf + batch.
 */
export interface ExpectedRow {
  item_id: string;
  location_id: string | null;
  batch_id: string | null;
  qty: string;
}

export interface ExpectedFilters {
  warehouse_id: string;
  location_id?: string;
  item_ids?: string[];
}

export interface StockCountListFilters {
  warehouse_id?: string;
  status?: CountStatus;
  count_type?: CountType;
  limit: number;
  offset: number;
}

export interface StockCountListResult {
  items: StockCountView[];
  total: number;
  page: number;
  limit: number;
}

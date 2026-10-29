import type { DocumentApprovalState } from '../../approvals/approvals.types';
import type { DocumentEventRow } from '../common/document-events.service';

export const PR_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'partially_converted',
  'converted',
  'cancelled',
] as const;

export type PurchaseRequestStatus = (typeof PR_STATUSES)[number];

export type PurchaseRequestSource = 'manual' | 'reorder_alert';

export interface PurchaseRequestRow {
  id: string;
  request_number: string;
  branch_id: string;
  warehouse_id: string | null;
  status: PurchaseRequestStatus;
  source: PurchaseRequestSource;
  reorder_alert_id: string | null;
  needed_by: string | null;
  notes: string | null;
  converted_order_id: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  approved_at: Date | null;
  rejected_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface PurchaseRequestLineRow {
  id: string;
  request_id: string;
  line_no: number;
  item_id: string;
  qty: string;
  /* FR-PUR-016 — quantity already put on purchase orders */
  qty_converted: string;
  uom_id: string;
  notes: string | null;
}

export interface PurchaseRequestLineView extends PurchaseRequestLineRow {
  item_sku: string;
  item_name: string;
  uom_code: string;
  uom_symbol: string;
}

export interface PurchaseRequestListItem extends PurchaseRequestRow {
  branch_name: string | null;
  warehouse_name: string | null;
  created_by_name: string | null;
  converted_order_number: string | null;
  line_count: number;
}

export interface PurchaseRequestView extends PurchaseRequestListItem {
  lines: PurchaseRequestLineView[];
  approval: DocumentApprovalState;
  events: DocumentEventRow[];
}

export interface PaginatedPurchaseRequests {
  items: PurchaseRequestListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface PurchaseRequestListFilters {
  status?: PurchaseRequestStatus;
  branch_id?: string;
  source?: PurchaseRequestSource;
  search?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
}

export interface RequestLineInsert {
  line_no: number;
  item_id: string;
  qty: string;
  uom_id: string;
  notes: string | null;
}

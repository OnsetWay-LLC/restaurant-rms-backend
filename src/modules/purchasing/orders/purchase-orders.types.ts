import type { DocumentApprovalState } from '../../approvals/approvals.types';
import type { DocumentEventRow } from '../common/document-events.service';

export const PO_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'sent',
  'partially_received',
  'received',
  'invoiced',
  'closed',
  'cancelled',
  'superseded',
] as const;

export type PurchaseOrderStatus = (typeof PO_STATUSES)[number];

export interface PurchaseOrderRow {
  id: string;
  po_number: string;
  supplier_id: string;
  branch_id: string;
  warehouse_id: string;
  status: PurchaseOrderStatus;
  order_date: string;
  expected_date: string | null;
  payment_terms_days: number;
  currency_code: string | null;
  subtotal: string;
  tax_total: string;
  total: string;
  source_request_id: string | null;
  source_rfq_id: string | null;
  revision_no: number;
  revision_of_id: string | null;
  superseded_by_id: string | null;
  revision_reason: string | null;
  supplier_reference: string | null;
  notes: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  approved_at: Date | null;
  rejected_reason: string | null;
  sent_at: Date | null;
  sent_by: string | null;
  closed_at: Date | null;
  closed_by: string | null;
  close_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface PurchaseOrderLineRow {
  id: string;
  order_id: string;
  line_no: number;
  item_id: string;
  uom_id: string;
  qty_ordered: string;
  qty_received: string;
  qty_invoiced: string;
  unit_price: string;
  tax_group_code: string | null;
  tax_rate: string;
  net_amount: string;
  tax_amount: string;
  line_total: string;
  notes: string | null;
}

export interface PurchaseOrderLineView extends PurchaseOrderLineRow {
  item_sku: string;
  item_name: string;
  uom_code: string;
  uom_symbol: string;
}

export interface PurchaseOrderListItem extends PurchaseOrderRow {
  supplier_code: string;
  supplier_name: string;
  branch_name: string | null;
  warehouse_name: string | null;
}

export interface PurchaseOrderView extends PurchaseOrderListItem {
  lines: PurchaseOrderLineView[];
  approval: DocumentApprovalState;
  events: DocumentEventRow[];
}

export interface PaginatedPurchaseOrders {
  items: PurchaseOrderListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface PurchaseOrderListFilters {
  status?: PurchaseOrderStatus;
  supplier_id?: string;
  branch_id?: string;
  warehouse_id?: string;
  search?: string;
  from?: string;
  to?: string;
  /* expected_date passed and still not fully received */
  overdue?: boolean;
  page: number;
  limit: number;
}

export interface PurchaseOrderProgressLine {
  line_no: number;
  line_id: string;
  item_id: string;
  item_sku: string;
  item_name: string;
  uom_id: string;
  uom_code: string;
  qty_ordered: string;
  qty_received: string;
  qty_invoiced: string;
  qty_remaining_to_receive: string;
  qty_received_not_invoiced: string;
  percent_received: string;
}

export interface PurchaseOrderProgress {
  order_id: string;
  po_number: string;
  status: PurchaseOrderStatus;
  lines: PurchaseOrderProgressLine[];
  totals: {
    qty_ordered: string;
    qty_received: string;
    qty_invoiced: string;
    percent_received: string;
  };
}

/*
 * A line of a draft purchase order as the caller sends it (already
 * validated numbers).
 */
export interface PurchaseOrderLineInput {
  item_id: string;
  uom_id: string;
  qty: number | string;
  unit_price?: number | string;
  tax_group_code?: string | null;
  notes?: string | null;
  /* FR-PUR-002: use the price of an agreement that already ended */
  confirm_expired_price?: boolean;
}

export interface PurchaseOrderDraftInput {
  supplier_id: string;
  warehouse_id: string;
  order_date?: string;
  expected_date?: string | null;
  payment_terms_days?: number;
  supplier_reference?: string | null;
  notes?: string | null;
  source_request_id?: string | null;
  source_rfq_id?: string | null;
  lines: PurchaseOrderLineInput[];
}

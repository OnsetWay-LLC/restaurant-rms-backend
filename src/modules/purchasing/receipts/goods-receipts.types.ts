import type { DocumentEventRow } from '../common/document-events.service';

export const RECEIPT_STATUSES = [
  'draft',
  'posted',
  'reversed',
  'cancelled',
] as const;

export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export interface GoodsReceiptRow {
  id: string;
  grn_number: string;
  order_id: string | null;
  supplier_id: string;
  branch_id: string;
  warehouse_id: string;
  status: ReceiptStatus;
  receipt_date: string;
  delivery_note_no: string | null;
  notes: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  qc_status: 'not_required' | 'pending' | 'passed' | 'partial' | 'rejected';
  inspected_by: string | null;
  inspected_at: Date | null;
  qc_notes: string | null;
  over_receipt_approved_by: string | null;
  over_receipt_approved_at: Date | null;
  over_receipt_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface GoodsReceiptLineRow {
  id: string;
  receipt_id: string;
  line_no: number;
  order_line_id: string | null;
  item_id: string;
  uom_id: string;
  qty_received: string;
  qty_rejected: string;
  unit_cost: string;
  tax_group_code: string | null;
  tax_rate: string;
  batch_no: string | null;
  expiry_date: string | null;
  location_id: string | null;
  reject_reason: string | null;
  reject_reason_code: string | null;
  qty_returned: string;
  qty_invoiced: string;
  movement_group_id: string | null;
  total_cost: string | null;
}

export interface GoodsReceiptLineView extends GoodsReceiptLineRow {
  item_sku: string;
  item_name: string;
  uom_code: string;
}

export interface GoodsReceiptView extends GoodsReceiptRow {
  supplier_code: string;
  supplier_name: string;
  warehouse_name: string;
  order_number: string | null;
  total_cost: string;
}

export interface ReceiptJournalEntryRef {
  id: string;
  entry_number: string;
  status: string;
}

export interface GoodsReceiptDetail extends GoodsReceiptView {
  lines: GoodsReceiptLineView[];
  events: DocumentEventRow[];
  /* the stock journal entries of this receipt (and of its reversals) */
  journal_entries: ReceiptJournalEntryRef[];
}

export interface PaginatedReceipts {
  items: GoodsReceiptView[];
  total: number;
  page: number;
  limit: number;
}

export interface ReceiptListFilters {
  status?: ReceiptStatus;
  supplier_id?: string;
  order_id?: string;
  warehouse_id?: string;
  from?: string;
  to?: string;
  search?: string;
  limit: number;
  offset: number;
}

/* a prepared line, ready to be inserted */
export interface PreparedReceiptLine {
  order_line_id: string | null;
  item_id: string;
  uom_id: string;
  qty_received: string;
  qty_rejected: string;
  unit_cost: string;
  tax_group_code: string | null;
  tax_rate: string;
  batch_no: string | null;
  expiry_date: string | null;
  location_id: string | null;
  reject_reason: string | null;
  reject_reason_code: string | null;
}

export interface ReceiptOrderRow {
  id: string;
  po_number: string;
  supplier_id: string;
  branch_id: string;
  warehouse_id: string;
  status: string;
}

export interface ReceiptOrderLineRow {
  id: string;
  order_id: string;
  line_no: number;
  item_id: string;
  uom_id: string;
  qty_ordered: string;
  qty_received: string;
  unit_price: string;
  tax_group_code: string | null;
  tax_rate: string;
}

export interface ReceiptWarehouseRow {
  id: string;
  name: string;
  branch_id: string | null;
  status: string;
  is_system: boolean;
}

export interface ReceiptSupplierRow {
  id: string;
  name: string;
  status: 'active' | 'inactive' | 'blacklisted';
  blacklist_reason: string | null;
  payment_terms_days: number;
}

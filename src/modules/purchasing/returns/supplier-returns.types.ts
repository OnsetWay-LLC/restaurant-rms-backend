/*
 * PUR — returns to suppliers. A return refers to posted goods-receipt
 * lines. Posting = stock out at cost against the supplier account (the
 * inventory posting settles source_type pur_return with the supplier) +
 * a tax reversal entry for the part that was already invoiced.
 */
export const RETURN_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'posted',
  'cancelled',
  'reversed',
] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];

export interface ReturnLineView {
  id: string;
  line_no: number;
  receipt_line_id: string | null;
  item_id: string;
  item_sku: string | null;
  item_name: string | null;
  uom_id: string;
  qty: string;
  unit_cost: string;
  tax_group_code: string | null;
  tax_rate: string;
  net_amount: string;
  /* tax of the whole returned quantity (display) */
  tax_amount: string;
  reason: string | null;
  batch_no: string | null;
  movement_group_id: string | null;
  /* stock cost and the input VAT posted inside the entry */
  cost_amount: string | null;
  posted_tax: string;
}

export interface ReturnEventView {
  id: string;
  event: string;
  from_status: string | null;
  to_status: string | null;
  note: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  created_at: Date;
}

export interface SupplierReturnView {
  id: string;
  return_number: string;
  status: ReturnStatus;
  supplier_id: string;
  supplier_name: string | null;
  receipt_id: string | null;
  receipt_number: string | null;
  invoice_id: string | null;
  branch_id: string;
  warehouse_id: string;
  return_date: string;
  reason: string;
  notes: string | null;
  subtotal: string;
  /*
   * Tax of the whole returned quantity (display). The journal entry
   * reverses only the part of it that was already invoiced.
   */
  tax_total: string;
  total: string;
  return_type: 'linked' | 'unlinked';
  reason_code: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  approval_note: string | null;
  tax_journal_entry_id: string | null;
  /* posting links (null until posted) */
  stock_movement_group_id: string | null;
  journal_entry_id: string | null;
  journal_entries: { id: string; entry_number: string }[];
  debit_note_id: string | null;
  /* stock cost of the goods that went back */
  cost_amount: string | null;
  /* input VAT reversed with it (the invoiced part) */
  tax_amount: string | null;
  refunded_amount: string;
  refundable_amount: string;
  posted_at: Date | null;
  posted_by: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
  lines: ReturnLineView[];
  events: ReturnEventView[];
}

export interface SupplierReturnListRow {
  id: string;
  return_number: string;
  status: ReturnStatus;
  supplier_id: string;
  supplier_name: string | null;
  receipt_id: string | null;
  receipt_number: string | null;
  branch_id: string;
  warehouse_id: string;
  return_date: string;
  reason: string;
  subtotal: string;
  tax_total: string;
  total: string;
  return_type: 'linked' | 'unlinked';
  created_at: Date;
}

export interface PaginatedReturns {
  items: SupplierReturnListRow[];
  total: number;
  page: number;
  limit: number;
}

/* internal rows */
export interface ReturnHeaderRow {
  id: string;
  return_number: string;
  supplier_id: string;
  receipt_id: string | null;
  invoice_id: string | null;
  branch_id: string;
  warehouse_id: string;
  status: ReturnStatus;
  return_date: string;
  reason: string;
  notes: string | null;
  subtotal: string;
  tax_total: string;
  total: string;
  return_type: 'linked' | 'unlinked';
  reason_code: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  approval_note: string | null;
  tax_journal_entry_id: string | null;
  cost_amount: string | null;
  posted_tax: string | null;
  journal_entry_id: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
}

export interface ReceiptLineRow {
  id: string;
  receipt_id: string;
  item_id: string;
  uom_id: string;
  qty_received: string;
  qty_returned: string;
  qty_invoiced: string;
  unit_cost: string;
  tax_group_code: string | null;
  tax_rate: string;
  batch_no: string | null;
}

export interface ReceiptHeaderRow {
  id: string;
  grn_number: string;
  supplier_id: string;
  branch_id: string;
  warehouse_id: string;
  status: string;
}

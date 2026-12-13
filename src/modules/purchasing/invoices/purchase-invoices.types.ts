import type { DocumentApprovalState } from '../../approvals/approvals.types';
import type { DocumentEventRow } from '../common/document-events.service';

export const INVOICE_STATUSES = [
  'draft',
  'blocked',
  'pending_approval',
  'posted',
  'reversed',
  'cancelled',
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_MATCH_STATUSES = [
  'not_checked',
  'matched',
  'within_tolerance',
  'blocked',
  'overridden',
  'no_order',
] as const;

export type InvoiceMatchStatus = (typeof INVOICE_MATCH_STATUSES)[number];

export const INVOICE_PAYMENT_STATUSES = [
  'unpaid',
  'partially_paid',
  'paid',
  'overdue',
] as const;

export type InvoicePaymentStatus = (typeof INVOICE_PAYMENT_STATUSES)[number];

export interface PurchaseInvoiceRow {
  id: string;
  invoice_number: string;
  supplier_id: string;
  supplier_invoice_no: string;
  branch_id: string;
  order_id: string | null;
  invoice_date: string;
  due_date: string;
  status: InvoiceStatus;
  match_status: InvoiceMatchStatus;
  override_reason: string | null;
  override_by: string | null;
  subtotal: string;
  tax_total: string;
  total: string;
  price_variance_total: string;
  /* FR-PUR-010 — the total printed on the supplier's invoice, and how far the lines are from it */
  declared_total: string | null;
  declared_total_diff: string | null;
  /* BR-PUR-13 — invoice currency (null = the book currency) and its rate to the book currency */
  currency_code: string | null;
  exchange_rate: string | null;
  exchange_rate_date: string | null;
  exchange_rate_stale: boolean;
  original_declared_total: string | null;
  /* every purchase order the invoice covers */
  orders?: { id: string; po_number: string }[];
  paid_amount: string;
  /* credit of returned (already invoiced) goods applied to this invoice */
  credited_amount: string;
  notes: string | null;
  journal_entry_id: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  rejected_reason: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface PurchaseInvoiceLineRow {
  id: string;
  invoice_id: string;
  line_no: number;
  receipt_line_id: string | null;
  order_line_id: string | null;
  item_id: string | null;
  expense_account_id: string | null;
  description: string | null;
  uom_id: string | null;
  qty: string;
  unit_price: string;
  tax_group_code: string | null;
  tax_rate: string;
  net_amount: string;
  tax_amount: string;
  line_total: string;
  received_unit_cost: string | null;
  price_variance: string;
  free_qty: string;
  /* value taken off the received cost because of free goods */
  free_cost_adjustment: string;
}

export interface PurchaseInvoiceLineView extends PurchaseInvoiceLineRow {
  item_sku: string | null;
  item_name: string | null;
  uom_code: string | null;
  expense_account_code: string | null;
  expense_account_name: string | null;
  receipt_number: string | null;
}

export interface PurchaseInvoiceView extends PurchaseInvoiceRow {
  supplier_code: string;
  supplier_name: string;
  order_number: string | null;
  balance: string;
  payment_status: InvoicePaymentStatus;
}

export interface InvoiceMatchResultView {
  id: string;
  invoice_line_id: string;
  line_no: number;
  item_sku: string | null;
  item_name: string | null;
  order_line_id: string | null;
  receipt_line_id: string | null;
  qty_ordered: string | null;
  qty_received: string | null;
  qty_invoiced_before: string | null;
  qty_invoice: string;
  order_price: string | null;
  receipt_cost: string | null;
  invoice_price: string;
  qty_variance: string;
  price_variance_pct: string;
  status: 'matched' | 'within_tolerance' | 'blocked';
  message: string | null;
  checked_at: Date;
}

export interface InvoicePaymentView {
  id: string;
  cash_voucher_id: string;
  voucher_number: string;
  voucher_date: string;
  amount: string;
  voided: boolean;
  voided_at: Date | null;
  created_at: Date;
  /* D20 */
  payment_method: string | null;
  reference: string | null;
  cash_account: { id: string; code: string; name: unknown } | null;
}

export interface PurchaseInvoiceDetail extends PurchaseInvoiceView {
  lines: PurchaseInvoiceLineView[];
  match_results: InvoiceMatchResultView[];
  payments: InvoicePaymentView[];
  approval: DocumentApprovalState;
  events: DocumentEventRow[];
}

export interface PaginatedInvoices {
  items: PurchaseInvoiceView[];
  total: number;
  page: number;
  limit: number;
}

export interface InvoiceListFilters {
  status?: InvoiceStatus;
  supplier_id?: string;
  match_status?: InvoiceMatchStatus;
  payment_status?: InvoicePaymentStatus;
  due_from?: string;
  due_to?: string;
  search?: string;
  limit: number;
  offset: number;
}

export interface PreparedInvoiceLine {
  receipt_line_id: string | null;
  order_line_id: string | null;
  item_id: string | null;
  expense_account_id: string | null;
  description: string | null;
  uom_id: string | null;
  qty: string;
  unit_price: string;
  tax_group_code: string | null;
  tax_rate: string;
  net_amount: string;
  tax_amount: string;
  line_total: string;
  received_unit_cost: string | null;
  price_variance: string;
  free_qty: string;
}

/* a receipt line with what the invoice needs to know about it */
export interface InvoiceReceiptLineRow {
  id: string;
  receipt_id: string;
  receipt_number: string;
  receipt_status: string;
  receipt_branch_id: string;
  receipt_warehouse_id: string;
  supplier_id: string;
  order_id: string | null;
  order_line_id: string | null;
  item_id: string;
  uom_id: string;
  qty_received: string;
  qty_returned: string;
  qty_invoiced: string;
  unit_cost: string;
  tax_group_code: string | null;
  tax_rate: string;
}

export interface InvoiceOrderLineRow {
  id: string;
  order_id: string;
  line_no: number;
  qty_ordered: string;
  qty_received: string;
  qty_invoiced: string;
  unit_price: string;
}

export interface InvoiceSupplierRow {
  id: string;
  name: string;
  status: string;
  payable_account_id: string | null;
  payment_terms_days: number;
}

export interface InvoiceAccountRow {
  id: string;
  book_branch_id: string;
  is_postable: boolean;
  is_active: boolean;
  account_type: string;
}

/* the result of the 3-way match of one invoice */
export interface MatchOutcome {
  match_status: 'matched' | 'within_tolerance' | 'blocked' | 'no_order';
  blocked: boolean;
  results: {
    invoice_line_id: string;
    order_line_id: string | null;
    receipt_line_id: string | null;
    qty_ordered: string | null;
    qty_received: string | null;
    qty_invoiced_before: string | null;
    qty_invoice: string;
    order_price: string | null;
    receipt_cost: string | null;
    invoice_price: string;
    qty_variance: string;
    price_variance_pct: string;
    status: 'matched' | 'within_tolerance' | 'blocked';
    message: string | null;
  }[];
}

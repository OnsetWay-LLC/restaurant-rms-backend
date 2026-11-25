import type { DocumentEventRow } from '../common/document-events.service';

export const RFQ_STATUSES = [
  'draft',
  'sent',
  'quoted',
  'partially_awarded',
  'awarded',
  'cancelled',
] as const;

export type RfqStatus = (typeof RFQ_STATUSES)[number];

export interface RfqRow {
  id: string;
  rfq_number: string;
  branch_id: string;
  warehouse_id: string;
  status: RfqStatus;
  deadline: string | null;
  source_request_id: string | null;
  notes: string | null;
  awarded_quote_id: string | null;
  awarded_order_id: string | null;
  sent_at: Date | null;
  awarded_at: Date | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface RfqLineRow {
  id: string;
  rfq_id: string;
  line_no: number;
  item_id: string;
  qty: string;
  uom_id: string;
  notes: string | null;
}

export interface RfqLineView extends RfqLineRow {
  item_sku: string;
  item_name: string;
  uom_code: string;
  uom_symbol: string;
}

export interface RfqListItem extends RfqRow {
  branch_name: string | null;
  warehouse_name: string | null;
  awarded_order_number: string | null;
  supplier_count: number;
  quote_count: number;
}

export interface RfqAttachmentView {
  id: string;
  file_name: string;
  size_bytes: number;
  content_type: string;
  uploaded_at: Date;
}

export interface RfqSupplierView {
  supplier_id: string;
  code: string;
  name: string;
  has_quote: boolean;
  email_to: string | null;
  /* reason of the last failed send (code), null when it did not fail */
  email_error: string | null;
  email_status:
    'not_sent' | 'sent' | 'failed' | 'viewed' | 'responded' | 'no_response';
  sent_at: Date | null;
  viewed_at: Date | null;
  responded_at: Date | null;
  /* lines | file | both — null until the supplier has a quote */
  quote_mode: 'lines' | 'file' | 'both' | null;
  total_amount: string | null;
  attachments: RfqAttachmentView[];
}

export interface RfqQuoteLineView {
  id: string;
  rfq_line_id: string;
  unit_price: string;
  tax_group_code: string | null;
  lead_time_days: number | null;
  /* FR-PUR-005 — per-line award */
  award_status: 'pending' | 'awarded' | 'not_awarded';
  award_note: string | null;
  awarded_order_id: string | null;
}

export interface RfqQuoteView {
  id: string;
  rfq_id: string;
  supplier_id: string;
  supplier_name: string;
  valid_until: string | null;
  payment_terms_days: number | null;
  notes: string | null;
  subtotal: string;
  quote_mode: 'lines' | 'file' | 'both';
  total_amount: string | null;
  received_at: Date;
  lines: RfqQuoteLineView[];
}

export interface RfqView extends RfqListItem {
  suppliers: RfqSupplierView[];
  lines: RfqLineView[];
  quotes: RfqQuoteView[];
  events: DocumentEventRow[];
}

export interface PaginatedRfqs {
  items: RfqListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface RfqListFilters {
  status?: RfqStatus;
  branch_id?: string;
  search?: string;
  page: number;
  limit: number;
}

export interface RfqComparisonCell {
  supplier_id: string;
  unit_price: string;
  line_net: string;
  tax_group_code: string | null;
  lead_time_days: number | null;
  is_lowest: boolean;
}

export interface RfqComparisonLine {
  rfq_line_id: string;
  line_no: number;
  item_id: string;
  item_sku: string;
  item_name: string;
  uom_code: string;
  qty: string;
  /* a supplier that did not quote the line is simply absent */
  offers: RfqComparisonCell[];
  lowest_supplier_id: string | null;
}

export interface RfqComparisonSupplier {
  supplier_id: string;
  quote_id: string;
  supplier_name: string;
  valid_until: string | null;
  payment_terms_days: number | null;
  /* net total of the quoted lines, tax excluded */
  subtotal: string;
  lines_quoted: number;
  covers_all_lines: boolean;
  expired: boolean;
}

export interface RfqComparison {
  rfq_id: string;
  rfq_number: string;
  status: RfqStatus;
  lines: RfqComparisonLine[];
  suppliers: RfqComparisonSupplier[];
  /* cheapest quote that covers every line and is not expired */
  recommended_quote_id: string | null;
}

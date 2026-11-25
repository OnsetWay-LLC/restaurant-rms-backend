import type { EinvoiceView } from '../../einvoicing/einvoice.service';
import type { BranchLegalIdentity } from '../../organization/ext/tax-identities/branch-legal-identity';

export interface InvoiceRow {
  id: string;
  branch_id: string;
  invoice_no: string;
  customer_id: string;
  source_contract_id: string | null;
  source_document_id: string | null;
  billing_period: string | null;
  status: string;
  invoice_date: string;
  due_date: string;
  payment_terms_days: number;
  currency_code: string;
  subtotal_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  /* X5: the special tax part of tax_amount */
  special_tax_amount: string;
  total_amount: string;
  paid_amount: string;
  credited_amount: string;
  written_off_amount: string;
  collection_status: string;
  collector_user_id: string | null;
  tax_channel: string;
  revenue_key: string;
  tax_exemption_id: string | null;
  tax_calculation_log_id: string | null;
  credit_hold_id: string | null;
  po_reference: string | null;
  notes: string | null;
  e_invoice_id: string | null;
  e_invoice_status: string | null;
  journal_entry_id: string | null;
  client_generated_id: string | null;
  submitted_at: Date | null;
  approved_at: Date | null;
  approved_by: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
  void_approved_by: string | null;
  written_off_at: Date | null;
  written_off_by: string | null;
  write_off_reason: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface InvoiceLineRow {
  id: string;
  invoice_id: string;
  line_no: number;
  item_id: string | null;
  description: string | null;
  qty: string;
  /* goods given free: no revenue, no tax; they leave stock at cost */
  free_qty: string;
  unit_price: string;
  discount_amount: string;
  line_subtotal: string;
  line_service_amount: string;
  line_tax_amount: string;
  /* X5 */
  line_special_tax_amount: string;
  line_total: string;
  tax_group_code: string | null;
  tax_rate: string | null;
  price_source: string;
  price_agreement_id: string | null;
  source_document_line_id: string | null;
}

export interface PreparedLine {
  line_no: number;
  item_id: string | null;
  description: string | null;
  qty: string;
  free_qty: string;
  unit_price: string;
  discount_amount: string;
  tax_group_code: string | null;
  price_source: 'manual' | 'item' | 'agreement';
  price_agreement_id: string | null;
  source_document_line_id: string | null;
}

export interface DraftLineInput {
  item_id?: string;
  description?: string;
  qty: number | string;
  free_qty?: number | string;
  unit_price?: number | string;
  discount_amount?: number | string;
  tax_group_code?: string;
  source_document_line_id?: string;
}

export interface DraftInput {
  customerId: string;
  branchId: string;
  currencyCode?: string;
  invoiceDate?: string;
  dueDays?: number;
  taxChannel?: string;
  revenueKey?: string;
  exemptionId?: string;
  poReference?: string;
  notes?: string;
  clientGeneratedId?: string;
  sourceContractId?: string;
  sourceDocumentId?: string;
  billingPeriod?: string;
  lines: DraftLineInput[];
  creditOverride?: { userId: string; reason: string };
  overrideDenied?: boolean;
}

export interface InvoiceView extends InvoiceRow {
  /* EIN: QR for the printed invoice (placeholder until the authority accepts) */
  einvoice: EinvoiceView;
  /* O1: legal name / tax number / commercial register of the issuing BRANCH */
  seller?: BranchLegalIdentity;
  balance: string;
  customer: { id: string; customer_no: string; name: string };
  lines: InvoiceLineRow[];
  warnings: string[];
}

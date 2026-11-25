/*
 * OUTPUT (sales) tax ledger. Every taxable sales document of a book,
 * line by line, grouped by tax group and rate, reconciled with the
 * output VAT accounts of the general ledger. INTERNAL report: it is
 * not an official filing.
 */
export const OUTPUT_DOCUMENT_TYPES = [
  'pos_invoice',
  'pos_refund',
  'sal_invoice',
  'sal_credit_note',
  'sal_void',
  'dlv_platform_order',
] as const;
export type OutputDocumentType = (typeof OUTPUT_DOCUMENT_TYPES)[number];

/*
 * standard   : tax charged at a rate above zero
 * zero_rated : zero rate, or a standard line whose tax was waived by an
 *              invoice exemption decision (goes to the zero-rated box)
 * exempt     : exempt group
 * unknown    : no tax group could be found for the line
 */
export type EffectiveTreatment =
  'standard' | 'zero_rated' | 'exempt' | 'unknown';

/* one line of a document as read from the database; amounts are SIGNED (refunds, credit notes and voids are negative) */
export interface OutputTaxSourceLine {
  document_type: OutputDocumentType;
  document_id: string;
  document_number: string;
  document_date: string;
  journal_entry_id: string | null;
  branch_id: string;
  party_name: string | null;
  tax_group_code: string | null;
  tax_treatment: string | null;
  tax_rate: string | null;
  net_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  exempted_by_decision: boolean;
  /* credit − debit of the document's journal entry on the output VAT accounts (same value on every line of the document) */
  gl_tax: string | null;
  /* T2: the menu item and the signed quantity of the line (special-tax tagging); absent in older fixtures */
  item_id?: string | null;
  quantity?: string | null;
}

export interface ClassifiedOutputLine extends OutputTaxSourceLine {
  treatment: EffectiveTreatment;
  rate: string;
  /* net of the line, plus the service charge when the tax was charged on it (standard lines only) */
  base: string;
}

export interface OutputTaxSummaryRow {
  tax_treatment: EffectiveTreatment;
  tax_group_code: string | null;
  tax_rate: string;
  taxable_base: string;
  zero_rated_amount: string;
  exempt_amount: string;
  unknown_amount: string;
  tax_amount: string;
  net_amount: string;
  lines: number;
  documents: number;
}

export interface OutputTaxTotals {
  taxable_base: string;
  zero_rated_amount: string;
  exempt_amount: string;
  unknown_amount: string;
  tax_amount: string;
  net_amount: string;
}

export interface OutputTaxRateRow {
  rate: string;
  taxable_base: string;
  tax_amount: string;
}

export interface OutputTaxDocumentLine {
  tax_group_code: string | null;
  tax_treatment: EffectiveTreatment;
  tax_rate: string;
  taxable_base: string;
  zero_rated_amount: string;
  exempt_amount: string;
  unknown_amount: string;
  tax_amount: string;
  net_amount: string;
  exempted_by_decision: boolean;
}

export interface OutputTaxDocument {
  document_type: OutputDocumentType;
  document_id: string;
  document_number: string;
  document_date: string;
  journal_entry_id: string | null;
  branch_id: string;
  party_name: string | null;
  net_amount: string;
  tax_amount: string;
  /* output VAT of the document's journal entry in the general ledger (null: no entry found) */
  gl_tax: string | null;
  /* gl_tax − tax_amount: the rounding of the bill that goes with the tax account */
  rounding: string | null;
  lines: OutputTaxDocumentLine[];
}

export interface OutputTaxDocumentTypeTotal {
  document_type: OutputDocumentType;
  documents: number;
  net_amount: string;
  tax_amount: string;
}

export interface OutputGlSourceRow {
  source_module: string;
  entry_type: string;
  amount: string;
}

export interface OutputGlFigures {
  accounts_mapped: boolean;
  /* output VAT per the general ledger: credits − debits, cash-voucher settlements left out */
  output_vat_net: string;
  collected: string;
  reductions: string;
  net_sales: string;
  by_source: OutputGlSourceRow[];
}

export type ReconciliationStatus =
  'reconciled' | 'differences' | 'accounts_not_mapped';

export interface OutputTaxReconciliation {
  status: ReconciliationStatus;
  accounts_mapped: boolean;
  /* total tax of the ledger report (sum of the document lines) */
  ledger_report_tax: string;
  /* output VAT per the general ledger for the same period / book / branch */
  gl_output_vat: string;
  /* gl_output_vat − ledger_report_tax */
  difference: string;
  /* part of the difference that is the bills' rounding (gl of the documents − their line tax) */
  documents_rounding: string;
  /* part of the difference from GL movements that belong to no document of this report (manual entries, other modules) */
  other_gl_movements: string;
  documents_gl_tax: string;
  documents_without_gl: number;
  /* all GL movements on the output VAT accounts by source, to find where `other_gl_movements` come from */
  gl_by_source: OutputGlSourceRow[];
  /* sales accounts net of discounts and returns, for information (the ledger report excludes service charge) */
  gl_net_sales: string;
  ledger_report_net: string;
  tolerance: string;
  note: string;
}

export interface OutputTaxLedgerView {
  book_branch_id: string;
  branch_id: string | null;
  from: string;
  to: string;
  summary: OutputTaxSummaryRow[];
  by_rate: OutputTaxRateRow[];
  totals: OutputTaxTotals;
  by_document_type: OutputTaxDocumentTypeTotal[];
  reconciliation: OutputTaxReconciliation;
  documents: {
    items: OutputTaxDocument[];
    total: number;
    page: number;
    page_size: number;
  };
}

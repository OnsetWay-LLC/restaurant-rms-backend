/* the code of a return template (JO_GST, JO_SPECIAL, GENERIC_VAT, or one the owner created) */
export type TaxReturnFormCode = string;
export type TaxReturnStatus = 'draft' | 'approved' | 'superseded';

/* how a figure of a box was obtained */
export type BoxSource =
  | 'ledger' /* the accounts mapped to output VAT / sales */
  | 'documents' /* approved purchase documents */
  | 'prior_return' /* carried from the previous approved return */
  | 'manual' /* typed in by the accountant */
  | 'defaulted' /* zero by default (adjustments / refunds not requested) */
  | 'formula'
  | 'needs_input'; /* no source in the system: the accountant must enter it */

export interface BoxFigure {
  amount: string | null;
  source: BoxSource;
}

export interface ReturnBox {
  key: string;
  label: string;
  /* not added to any total (an "of which" line) */
  memo?: boolean;
  section?: 'sales' | 'purchases' | 'totals' | 'adjustments';
  value?: BoxFigure;
  tax?: BoxFigure;
  /* what the accountant has to provide when a figure is `needs_input` */
  required_source?: string;
  /* sales boxes taken from the output tax ledger: the actual rates behind the figure (a column can hold several rates) */
  rates?: { rate: string; value: string; tax: string }[];
}

/* what the accountant types: { "7": { value: "0" }, "3.16": { value, tax } } */
export type ManualInputs = Record<string, { value?: string; tax?: string }>;

export interface PurchaseDocLine {
  document_type: 'invoice' | 'supplier_return';
  document_id: string;
  treatment: string; /* standard | zero_rated | exempt | unknown */
  tax_rate: string; /* percent, e.g. "16.0000" */
  target: 'inventory' | 'asset' | 'expense';
  review_status: 'eligible' | 'not_eligible' | 'unreviewed';
  net_amount: string;
  tax_amount: string;
}

export interface CalculatorInput {
  form: TaxReturnFormCode;
  /* sales from the ledger (net of discounts and returns) and the output tax */
  sales: { net: string; tax: string };
  /* the owner's configured standard rates for the period (percent) */
  configured_rates: number[];
  purchases: PurchaseDocLine[];
  prior_carry: string | null;
  manual: ManualInputs;
  /* the OUTPUT tax ledger of the period; absent: sales boxes fall back to the ledger totals */
  output_ledger?: OutputLedgerFigures;
}

export interface Warning {
  code: string;
  message: string;
  details?: unknown;
}

export interface CalculatedReturn {
  form_code: TaxReturnFormCode;
  boxes: ReturnBox[];
  /* payable (+) / refundable (−) for the period = tax of box 14 − box 15 */
  net_payable: string;
  complete: boolean;
  warnings: Warning[];
  /* the output ledger totals behind the sales boxes (kept in the approved snapshot) */
  output_ledger?: OutputLedgerFigures;
  /* T2: the template (code, version) the boxes were calculated with; absent on snapshots approved before templates existed */
  template?: {
    code: string;
    version: number;
    id: string | null;
    official_form_code: string | null;
  };
  /* T2: keys of the boxes still waiting for a figure */
  missing?: string[];
}

export interface TaxReturnRow {
  id: string;
  form_code: TaxReturnFormCode;
  return_type: 'regular' | 'amended';
  amends_id: string | null;
  book_branch_id: string;
  branch_id: string | null;
  period_from: string;
  period_to: string;
  status: TaxReturnStatus;
  manual_inputs: ManualInputs;
  snapshot: (CalculatedReturn & { generated_at: string }) | null;
  snapshot_hash: string | null;
  filing_reference: string | null;
  filing_recorded_by: string | null;
  filing_recorded_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  /* T2: the template the return was prepared with (null on returns created before templates existed) */
  template_id: string | null;
  template_code: string | null;
  template_version: number | null;
  due_date: string | null;
  paid_amount: string | null;
  paid_on: string | null;
  payment_reference: string | null;
}

/*
 * What the OUTPUT tax ledger contributes to the sales boxes (by the rate
 * the documents carry; the rates are the owner's, not this code's).
 */
export interface OutputLedgerFigures {
  /* documents (lines) behind the figures */
  documents: number;
  /* standard-rated sales and their tax, by actual rate (percent, 4 decimals) */
  by_rate: { rate: string; value: string; tax: string }[];
  zero_rated: string;
  exempt: string;
  /* lines without a tax group: excluded from every box */
  unknown: { value: string; tax: string; lines: number };
  /* tax found on zero-rated / exempt lines (should be 0) */
  tax_on_non_taxable: string;
  /* total tax of the ledger report (every line) */
  report_tax: string;
  gl_output_vat: string;
  difference: string;
  documents_rounding: string;
  other_gl_movements: string;
  reconciliation_status: 'reconciled' | 'differences' | 'accounts_not_mapped';
}

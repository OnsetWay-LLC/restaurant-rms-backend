export type TaxReturnFormCode = 'JO_GST' | 'JO_SPECIAL';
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
}

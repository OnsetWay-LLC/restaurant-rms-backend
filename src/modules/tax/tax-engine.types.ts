import type { TaxBasis, TaxChannel, TaxTreatment } from './tax.types';

/*
 * TAX part T-2 — tax.compute result. Line amounts keep 4 decimals;
 * the order totals are rounded once (ROUND_HALF_UP, 2 decimals).
 */
export type TaxGroupSource =
  | 'line'
  | 'channel'
  | 'item_channel'
  | 'item'
  | 'combo_channel'
  | 'combo'
  | 'category';

export interface ComputedLine {
  line_no: number;
  item_id: string | null;
  combo_id: string | null;
  tax_group_code: string;
  tax_group_source: TaxGroupSource;
  tax_treatment: TaxTreatment;
  rate: string;
  rate_source: 'head_office' | 'branch' | 'treatment';
  quantity: string;
  unit_price: string;
  discount_amount: string;
  gross_amount: string;
  net_amount: string;
  service_charge_amount: string;
  service_charge_exempt: boolean;
  sales_tax_amount: string;
  /*
   * T-3: the sales tax not charged because of the invoice exemption.
   */
  exempted_tax_amount: string;
  /*
   * X5: special tax of the line (sales only): per unit or % of the net,
   * its group, and the amount the sales tax was calculated on
   * (net + special [+ taxable service charge]).
   */
  special_tax_group_code: string | null;
  special_tax_amount: string;
  taxable_amount: string;
  line_total: string;
}

export interface BreakdownEntry {
  tax_type: 'service_charge' | 'sales_tax' | 'special_tax';
  tax_group_code: string | null;
  tax_treatment: TaxTreatment | null;
  rate: string;
  base: string;
  amount: string;
  /*
   * T-3: the tax not charged because of the invoice exemption.
   */
  exempted_amount?: string;
}

export interface ComputeTotals {
  subtotal: string;
  service_charge: string;
  /* X5: special tax (0 when no item carries one) */
  special_tax: string;
  /* X5: what the sales tax was calculated on: net + special [+ taxable service charge] */
  taxable_amount: string;
  sales_tax: string;
  tip: string;
  grand_total: string;
}

export interface ComputeResult {
  calculation_log_id: string;
  branch_id: string;
  channel: TaxChannel;
  tax_date: string;
  currency_code: string;
  tax_basis: TaxBasis;
  price_includes_tax: boolean;
  service_charge_taxable: boolean | null;
  lines: ComputedLine[];
  breakdown: BreakdownEntry[];
  raw: ComputeTotals;
  totals: ComputeTotals;
  raw_amount: string;
  rounded_amount: string;
  rounding_adjustment: string;
  exemption: {
    id: string;
    reason_code: string;
    reason_name: string;
    entity_name: string;
    certificate_no: string | null;
    approved_tax_amount: string;
    exempted_amount: string;
    used: boolean;
  } | null;
}

export interface CalculationLogRow {
  id: string;
  branch_id: string;
  branch_name: string;
  channel: string;
  source_document_type: string;
  source_document_id: string | null;
  tax_date: string;
  currency_code: string;
  raw_amount: string;
  rounded_amount: string;
  rounding_adjustment: string;
  estimated: boolean;
  client_occurred_at: Date | null;
  server_received_at: Date;
  created_by: string | null;
  created_by_name: string | null;
}

export interface CalculationLogDetail extends CalculationLogRow {
  request_payload: unknown;
  response_payload: unknown;
  breakdown: unknown;
}

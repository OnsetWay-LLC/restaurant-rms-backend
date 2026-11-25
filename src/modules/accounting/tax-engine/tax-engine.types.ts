import type {
  BoxSource,
  ManualInputs,
  OutputLedgerFigures,
  PurchaseDocLine,
  ReturnBox,
  Warning,
} from '../tax-returns/tax-return.types';

/*
 * T2_TAX_RETURN: a tax return is DATA, not code. A template (one per
 * country / tax / form version) lists its boxes; each box column
 * (value, tax) says where its figure comes from: a data source of the
 * system, a formula over other boxes, the previous return, a constant
 * or a figure typed in by the accountant.
 */

export type TemplateStatus = 'draft' | 'active' | 'archived';

export type TaxKind =
  'vat' | 'gst' | 'sales_tax' | 'special' | 'withholding' | 'other';

export const TAX_KINDS: TaxKind[] = [
  'vat',
  'gst',
  'sales_tax',
  'special',
  'withholding',
  'other',
];

export const BOX_SECTIONS = [
  'sales',
  'purchases',
  'totals',
  'adjustments',
] as const;
export type BoxSection = (typeof BOX_SECTIONS)[number];

/* how a tax group is reported on the return (tax_group_return_classes) */
export const RETURN_CLASSES = [
  'standard',
  'zero_rated',
  'export',
  'non_taxable',
  'exempt',
] as const;
export type ReturnClass = (typeof RETURN_CLASSES)[number];

/* ------------------------------ data sources ------------------------ */

export const DATA_SOURCES = [
  'sales.taxable',
  'sales.zero_rated',
  'sales.export',
  'sales.non_taxable',
  'sales.exempt',
  'purchases.taxable',
  'purchases.zero_rated',
  'purchases.exempt',
  'purchases.exempt_and_imports',
  'imports.taxable',
  'imports.zero_rated',
  'imports.services',
  'imports.deferred',
  'imports.exempt',
  'special.purchases',
  'special.imports',
  'special.exempt_purchases_and_imports',
  'special.sales',
  'special.sales_zero_rated',
  'special.exports',
  'special.sales_exempt',
  'adjustments.registrant',
  'adjustments.department',
  'gl.net_sales',
  'gl.output_tax',
  'gl.input_tax',
] as const;
export type DataSourceCode = (typeof DATA_SOURCES)[number];

/* what a data source needs the engine to know about the rate columns */
export interface SourceParams {
  /* percent values this box takes; 'other' = every rate no sibling box claims; 'all' = every rate */
  rates?: number[] | 'other' | 'all';
  /* purchases.taxable only: documents posted to inventory / an asset account / an expense account */
  target?: 'inventory' | 'asset' | 'expense';
}

export type CellKind = 'data' | 'formula' | 'manual' | 'prior' | 'constant';

export interface CellSpec {
  kind: CellKind;
  /* data */
  source?: DataSourceCode;
  params?: SourceParams;
  /* formula: see tax-expression.ts */
  expr?: string;
  /* prior: the box (and column) of the previous approved return of the same template */
  prior_box?: string;
  prior_col?: 'value' | 'tax';
  /* no previous approved return: 'gl_opening_credit' = the credit balance of the VAT accounts before the period, 'zero' = 0 */
  prior_fallback?: 'gl_opening_credit' | 'zero';
  /* constant */
  constant?: string;
  /* manual / data / prior: used when nothing else gives a figure ("0" for questions answered no) */
  default?: string;
  /* shown when the figure is missing */
  required_source?: string;
  /* a typed figure replaces a data / prior / formula figure (default: true for data and prior, false for formula) */
  allow_override?: boolean;
}

export type Verification =
  /* wording / number read from the authority's published form or law */
  | 'official_text'
  /* follows the sample returns of the team lead; compare with the portal before filing */
  | 'sample_return'
  /* created by the user */
  | 'user';

export interface BoxDef {
  key: string;
  section: BoxSection;
  sort_order: number;
  label_ar: string;
  label_en: string;
  /* "of which" line: not added to any total */
  memo: boolean;
  /* the number printed on the authority's form when it differs from the key */
  official_no: string | null;
  official_ref: string | null;
  verification: Verification;
  value: CellSpec | null;
  tax: CellSpec | null;
  /* if one box of the group is typed in, every box of the group takes only typed figures (a split must be consistent) */
  manual_group: string | null;
  help_ar: string | null;
  help_en: string | null;
}

export interface DueDateRule {
  /* last day of the month `months` after the period end (month-end periods) */
  type:
    'end_of_month_after' | 'days_after_period_end' | 'months_after_same_day';
  months?: number;
  days?: number;
}

export interface PenaltyRule {
  /* fraction of the tax due per week or part of a week late (0.004 = 4 per thousand) */
  rate_per_week: string;
  max_fraction: string | null;
  source: string | null;
}

export interface CheckDef {
  code: string;
  /* a formula; a non-zero result is a violation */
  expr: string;
  message_ar: string;
  message_en: string;
  blocking: boolean;
}

export interface TemplateDef {
  id: string | null;
  code: string;
  version: number;
  status: TemplateStatus;
  regime_code: string | null;
  country_code: string;
  tax_kind: TaxKind;
  name_ar: string;
  name_en: string;
  official_form_code: string | null;
  /* months of one tax period; null = the owner's tax setup decides */
  period_months: number | null;
  due_date_rule: DueDateRule;
  penalty_rule: PenaltyRule | null;
  /* formula of the net payable (+) / refundable (-) shown at the top */
  net_payable_expr: string;
  /* the box whose tax carries to the next period */
  carry_box: string | null;
  checks: CheckDef[];
  boxes: BoxDef[];
  sources: string[];
  notes: string | null;
  is_system: boolean;
}

/* ------------------------------ facts ------------------------------- */

/* one sales line of the output tax ledger, already classified */
export interface SalesLineFact {
  document_type: string;
  document_id: string;
  tax_group_code: string | null;
  /* standard | zero_rated | exempt | unknown, from the document */
  treatment: 'standard' | 'zero_rated' | 'exempt' | 'unknown';
  /* how the owner reports the group (tax_group_return_classes); defaults to the treatment */
  report_class: ReturnClass | 'unknown';
  rate: string;
  net: string;
  base: string;
  tax: string;
  item_id: string | null;
  quantity: string | null;
}

export interface SalesFacts {
  /* false: the sales ledger was not read (template without sales sources) */
  available: boolean;
  /* reconciliation figures of the output tax ledger (warnings and the reconciliation view) */
  ledger?: OutputLedgerFigures;
  documents: number;
  lines: SalesLineFact[];
  gl_net_sales: string;
  gl_output_tax: string;
}

export interface CustomsLineFact {
  declaration_id: string;
  declaration_no: string;
  declaration_type: 'import' | 'imported_service' | 'export';
  line_id: string;
  treatment: 'standard' | 'zero_rated' | 'exempt';
  tax_rate: string;
  value: string;
  tax: string;
  deferred: boolean;
  review_status: 'eligible' | 'not_eligible' | 'unreviewed';
  special_group_code: string | null;
  special_tax: string;
}

export interface SpecialLineFact {
  origin: 'purchase' | 'import' | 'sale';
  document_type: string;
  document_id: string;
  special_group_code: string;
  treatment: 'standard' | 'zero_rated' | 'exempt';
  report_class: ReturnClass;
  value: string;
  /* special tax on the line: the rate of the group applied to the value (or the quantity), or the amount stated on the customs line */
  tax: string;
  tax_estimated: boolean;
  review_status: 'eligible' | 'not_eligible' | 'unreviewed' | 'n/a';
}

export interface GlFacts {
  vat_accounts_mapped: boolean;
  net_sales: string;
  output_tax: string;
  input_tax: string;
  /* output − input before the period (negative = a credit brought forward) */
  opening_balance: string;
}

export interface PriorReturnFact {
  return_id: string;
  period_to: string;
  boxes: Record<string, { value: string | null; tax: string | null }>;
}

export interface ReturnFacts {
  period: { from: string; to: string };
  configured_rates: number[];
  sales: SalesFacts;
  purchases: PurchaseDocLine[];
  customs: CustomsLineFact[];
  special: SpecialLineFact[];
  adjustments: { registrant: string; department: string; count: number };
  prior: PriorReturnFact | null;
  gl: GlFacts;
}

/* ------------------------------ result ------------------------------ */

export interface EngineBox extends ReturnBox {
  label_ar: string;
  label_en: string;
  official_no: string | null;
  verification: Verification;
}

export interface EngineResult {
  form_code: string;
  template: {
    code: string;
    version: number;
    id: string | null;
    official_form_code: string | null;
  };
  boxes: EngineBox[];
  net_payable: string;
  complete: boolean;
  warnings: Warning[];
  /* keys of boxes still waiting for a figure */
  missing: string[];
}

export type { BoxSource, ManualInputs };

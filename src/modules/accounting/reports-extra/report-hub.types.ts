import type { PrintDocument } from '../../reports-registry/print/report-print.types';

export type HubLang = 'ar' | 'en';

/*
 * R2_REPORT_COVERAGE - every hub report is computed once into `data`
 * (the JSON the screen shows) and `doc` (the same figures as a printable
 * table, so Excel / PDF / Word / CSV / print come from the N3 writers).
 */
export interface HubRun<T> {
  data: T;
  doc: PrintDocument;
  branchId: string | null;
  params: Record<string, unknown>;
  reportCode: string;
}

export type HubExportKey =
  | 'journal'
  | 'trial_balance'
  | 'general_ledger'
  | 'account_statement'
  | 'income_statement'
  | 'balance_sheet'
  | 'cash_flow'
  | 'equity_changes'
  | 'trial_balance_levels'
  | 'year_over_year'
  | 'post_closing_trial_balance'
  | 'sales_tax'
  | 'declaration_summary';

export const HUB_EXPORT_KEYS: readonly HubExportKey[] = [
  'journal',
  'trial_balance',
  'general_ledger',
  'account_statement',
  'income_statement',
  'balance_sheet',
  'cash_flow',
  'equity_changes',
  'trial_balance_levels',
  'year_over_year',
  'post_closing_trial_balance',
  'sales_tax',
  'declaration_summary',
];

/* ---------------------------- level report ----------------------------- */

export interface LevelRow {
  account_id: string;
  code: string;
  name: string;
  level: number;
  parent_account_id: string | null;
  account_type: string;
  normal_balance: string;
  has_children: boolean;
  /* children are hidden because the depth stops here */
  collapsed: boolean;
  opening_debit: string;
  opening_credit: string;
  period_debit: string;
  period_credit: string;
  closing_debit: string;
  closing_credit: string;
}

export interface TrialBalanceByLevelView {
  book_branch_id: string;
  branch_id: string | null;
  from: string | null;
  to: string;
  depth: number;
  max_level: number;
  rows: LevelRow[];
  /* of the whole book (leaf accounts), whatever the depth */
  totals: {
    opening_debit: string;
    opening_credit: string;
    period_debit: string;
    period_credit: string;
    closing_debit: string;
    closing_credit: string;
  };
  /* the rows of the deepest level shown + the leaves above it add up to the totals */
  shown_rows_closing_debit: string;
  shown_rows_closing_credit: string;
  is_balanced: boolean;
  difference: string;
}

/* ---------------------------- year over year --------------------------- */

export interface YearOverYearRow {
  account_id: string;
  code: string;
  name: string;
  level: number;
  parent_account_id: string | null;
  account_type: string;
  normal_balance: string;
  /* period: movement of the period; closing: balance at the end date */
  basis: 'period' | 'closing';
  current: string;
  prior: string;
  change: string;
  /* null when the prior figure is zero */
  change_pct: string | null;
}

export interface YearOverYearView {
  book_branch_id: string;
  branch_id: string | null;
  current_period: { from: string; to: string };
  prior_period: { from: string; to: string };
  depth: number;
  rows: YearOverYearRow[];
  /* net result of the two periods (revenue - expense) in the natural direction */
  net_result: {
    current: string;
    prior: string;
    change: string;
    change_pct: string | null;
  };
}

/* ------------------------- post-closing trial balance ------------------ */

export interface PostClosingRow {
  account_id: string;
  code: string;
  name: string;
  level: number;
  parent_account_id: string | null;
  account_type: string;
  normal_balance: string;
  is_postable: boolean;
  debit: string;
  credit: string;
}

export interface PostClosingTrialBalanceView {
  book_branch_id: string;
  branch_id: string | null;
  as_of: string;
  fiscal_year: number | null;
  /* the year has an approved closing (status closed) */
  year_closed: boolean;
  rows: PostClosingRow[];
  total_debit: string;
  total_credit: string;
  /* debit - credit of the balance-sheet accounts; not zero = the year is not closed */
  difference: string;
  is_balanced: boolean;
  /* income / expense accounts that still carry a balance at as_of (debit - credit) */
  pnl_remaining: string;
  warnings: { code: string; message: string }[];
}

/* ------------------------------- tax ----------------------------------- */

export interface SalesTaxHubRow {
  document_type: string;
  document_number: string;
  document_date: string;
  party_name: string | null;
  tax_group_code: string | null;
  treatment: string;
  tax_rate: string;
  taxable_base: string;
  zero_rated_amount: string;
  exempt_amount: string;
  tax_amount: string;
  net_amount: string;
}

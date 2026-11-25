import type { AccountType, NormalBalance } from '../accounting.constants';
import type { AccountNames } from '../chart-names.i18n';

import type { ClosingMode } from './dto/closing-mode';

export interface ReportAccountRow {
  id: string;
  code: string;
  name: string;
  /* the name per language; show names[lang] ?? name */
  names: AccountNames;
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_active: boolean;
  book_branch_id: string;
  statement?: string;
  type_code?: string | null;
  system_key?: string | null;
  counterpart_branch_id?: string | null;
  mother_account_code?: string | null;
  cash_flow_class?: 'cash' | 'operating' | 'investing' | 'financing' | null;
}

/*
 * Display precision of the restaurant currency (ISO 4217 minor units:
 * JOD = 3). Amounts stay exact (4 decimals) in the data; a screen rounds
 * to `decimals` for display only.
 */
export interface ReportCurrency {
  code: string | null;
  decimals: number;
}

export interface LedgerFilters {
  accountId: string;
  from?: string;
  to?: string;
  branchId?: string;
  /* before_closing: the closing entry and its reversal are left out */
  excludeClosing?: boolean;
}

/* the side a balance really sits on (`zero` = no balance) */
export type BalanceSide = 'debit' | 'credit' | 'zero';

/*
 * The other side of the entry, seen from one ledger line: one account,
 * several accounts (a compound entry; open the entry to see them all),
 * or none.
 */
export interface LedgerCounter {
  kind: 'none' | 'single' | 'multiple';
  count: number;
  account: { id: string; code: string; name: string } | null;
}

/*
 * The document an entry came from. `available: false` = the entry names
 * a source this system cannot find (deleted or unknown); the reference
 * is still returned. `can_open` only says the user holds the view
 * permission of that document for this book: the document's own route
 * checks again when it is opened.
 */
export interface LedgerSourceRef {
  module: string | null;
  event_id: string | null;
  type: string | null;
  number: string | null;
  available: boolean;
  path: string | null;
  permission: string | null;
  can_open: boolean;
}

export interface ReportWarning {
  code: string;
  message: string;
}

export interface SumRow {
  debit: string;
  credit: string;
  line_count: string;
}

export interface LedgerLineRow {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  entry_type: string;
  entry_status: string;
  entry_description: string | null;
  line_id: string;
  line_no: number;
  line_description: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
  branch_id: string | null;
  branch_name: string | null;
  debit: string;
  credit: string;
  /* ACC-FX: the line in its own currency (null = restaurant currency) */
  currency_code: string | null;
  original_debit: string | null;
  original_credit: string | null;
  fx_rate: string | null;
  fx_is_stale: boolean;
  /* the date the entry was posted by the system (entry_date = accounting date) */
  posted_at: string | null;
  source_module: string | null;
  source_event_id: string | null;
  posting_group_id: string | null;
  counter_count: string;
  counter_account_id: string | null;
  counter_code: string | null;
  counter_name: string | null;
  cumulative_net: string;
}

export interface LedgerLineView {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  entry_type: string;
  entry_status: string;
  entry_description: string | null;
  line_id: string;
  line_no: number;
  line_description: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
  branch_id: string | null;
  branch_name: string | null;
  debit: string;
  credit: string;
  /* ACC-FX: the line in its own currency (null = restaurant currency) */
  currency_code: string | null;
  original_debit: string | null;
  original_credit: string | null;
  fx_rate: string | null;
  fx_is_stale: boolean;
  posted_at: string | null;
  source_module: string | null;
  source_event_id: string | null;
  posting_group_id: string | null;
  /* the number of the source document, when it was found */
  document_number: string | null;
  source: LedgerSourceRef | null;
  counter: LedgerCounter;
  /* GET this path for the full entry (every line) */
  entry_path: string;
  running_balance: string;
  /* the side the running balance really sits on */
  balance_side: BalanceSide;
}

/*
 * FR-ACC-011 — balances are signed in the account's natural direction:
 * debit-normal → debit − credit; credit-normal → credit − debit.
 */
export interface GeneralLedgerView {
  account: ReportAccountRow;
  includes_sub_accounts: boolean;
  from: string | null;
  /* the effective end date: never after today (restaurant timezone) */
  to: string;
  /* what the caller sent; `to_clamped` = it was after today */
  requested_to: string | null;
  to_clamped: boolean;
  /* `branch_analysis` when branch_id filters the lines of the book */
  report_kind: ReportKind;
  closing_mode: ClosingMode;
  currency: ReportCurrency;
  branch_id: string | null;
  opening_balance: string;
  opening_side: BalanceSide;
  period_debit: string;
  period_credit: string;
  /* period debit − credit in the account's natural direction */
  period_net: string;
  closing_balance: string;
  closing_side: BalanceSide;
  items: LedgerLineView[];
  total: number;
  page: number;
  limit: number;
}

export interface TrialBalanceAggregateRow {
  account_id: string;
  opening_debit: string;
  opening_credit: string;
  period_debit: string;
  period_credit: string;
}

export interface TrialBalanceAmounts {
  opening_debit: string;
  opening_credit: string;
  period_debit: string;
  period_credit: string;
  closing_debit: string;
  closing_credit: string;
}

export interface TrialBalanceRow extends TrialBalanceAmounts {
  account_id: string;
  code: string;
  name: string;
  names: AccountNames;
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_active: boolean;
}

/*
 * `book`: the entries of one accounting book, complete → must balance.
 * `branch_analysis`: only the lines tagged with one branch. An entry can
 * carry lines of several branches (and the inter-entity current
 * accounts sit on the other side), so this view is an analysis and its
 * debit and credit need not be equal.
 */
export type ReportKind = 'book' | 'branch_analysis';

export interface TrialBalanceView {
  from: string | null;
  to: string;
  requested_to: string | null;
  to_clamped: boolean;
  /* ACC-ENT: the book of the report */
  book_branch_id: string;
  branch_id: string | null;
  report_kind: ReportKind;
  closing_mode: ClosingMode;
  accounts: TrialBalanceRow[];
  totals: TrialBalanceAmounts;
  /* the real result of the check, never forced */
  is_balanced: boolean;
  /* false for a branch analysis: a difference there is not an error */
  balance_expected: boolean;
  balance_note: string | null;
  difference: string;
  warnings: ReportWarning[];
}

/*
 * GET /accounting/general-ledger — the first level of the ledger screen:
 * every account of a book. Balances are in the account's natural
 * direction with the side they really sit on.
 */
export interface LedgerOverviewRow {
  account_id: string;
  code: string;
  name: string;
  names: AccountNames;
  account_type: AccountType;
  normal_balance: NormalBalance;
  level: number;
  is_postable: boolean;
  is_active: boolean;
  parent_account_id: string | null;
  opening_balance: string;
  opening_side: BalanceSide;
  period_debit: string;
  period_credit: string;
  period_net: string;
  closing_balance: string;
  closing_side: BalanceSide;
  /* the closing balance sits opposite to the account's nature */
  is_reverse_balance: boolean;
  /* the account has lines in the period (a zero row may still carry a balance) */
  has_movement: boolean;
  /* tree navigation: a header can be expanded; a leaf opens its ledger */
  has_children: boolean;
  children_count: number;
  /* false: the row is only here as the parent of a match (a search) */
  is_match: boolean;
  /* GET this path (same filters) for the movements of the account */
  ledger_path: string;
}

export interface LedgerOverviewCounts {
  /* every account of the book */
  all_accounts: number;
  /* accounts with no opening, no movement and no balance in the period */
  zero_accounts: number;
  /* rows in this response */
  shown: number;
  /* rows left out by the filters (hide_zero, search, type, code range) */
  hidden_by_filters: number;
}

export interface LedgerOverviewView {
  book_branch_id: string;
  branch_id: string | null;
  report_kind: ReportKind;
  closing_mode: ClosingMode;
  from: string | null;
  to: string;
  requested_to: string | null;
  to_clamped: boolean;
  currency: ReportCurrency;
  accounts: LedgerOverviewRow[];
  total: number;
  counts: LedgerOverviewCounts;
  /* over all the accounts of the book, whatever the display filters */
  totals: TrialBalanceAmounts;
  is_balanced: boolean;
  balance_expected: boolean;
  balance_note: string | null;
  difference: string;
  warnings: ReportWarning[];
}

/*
 * ACC-ENT — consolidated view: the mother's tree with one column per
 * entity and the group total (intra-group current accounts excluded).
 */
export interface ConsolidatedEntity {
  branch_id: string;
  branch_name: string;
  is_mother: boolean;
  mode: string;
  linked_to_mother: boolean;
  /* O1: company_owned | franchise | managed_third_party */
  contract_type: string;
}

export interface ConsolidatedNode {
  /* mother account id, or "<branch_id>:<account_id>" for an account of
     one branch only */
  id: string;
  code: string;
  name: string;
  level: number;
  account_type: string;
  normal_balance: string;
  statement: string | null;
  parent_id: string | null;
  /* set on an account that exists in one branch only */
  branch_only_of: string | null;
  /* 1108 / 2105: excluded from the total */
  eliminated: boolean;
  /* natural sign, per entity (branch_id → amount) */
  columns: Record<string, string>;
  total: string;
  children: ConsolidatedNode[];
}

export interface ConsolidationCheck {
  branch_id: string;
  branch_name: string;
  /* 1108 in the mother (debit = the branch owes the mother) */
  mother_balance: string;
  /* 2105 in the branch (credit = it owes the mother) */
  branch_balance: string;
  difference: string;
  matched: boolean;
}

export interface ConsolidatedView {
  from: string | null;
  to: string;
  entities: ConsolidatedEntity[];
  accounts: ConsolidatedNode[];
  checks: ConsolidationCheck[];
  /* O1: the ownership scope that was applied */
  ownership_scope: 'owned' | 'all' | 'franchise';
}

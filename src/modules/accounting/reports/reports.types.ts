import type { AccountType, NormalBalance } from '../accounting.constants';

export interface ReportAccountRow {
  id: string;
  code: string;
  name: string;
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_active: boolean;
}

export interface LedgerFilters {
  accountId: string;
  from?: string;
  to?: string;
  branchId?: string;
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
  running_balance: string;
}

/*
 * FR-ACC-011 — balances are signed in the account's natural direction:
 * debit-normal → debit − credit; credit-normal → credit − debit.
 */
export interface GeneralLedgerView {
  account: ReportAccountRow;
  includes_sub_accounts: boolean;
  from: string | null;
  to: string | null;
  branch_id: string | null;
  opening_balance: string;
  period_debit: string;
  period_credit: string;
  closing_balance: string;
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
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_active: boolean;
}

export interface TrialBalanceView {
  from: string | null;
  to: string;
  branch_id: string | null;
  accounts: TrialBalanceRow[];
  totals: TrialBalanceAmounts;
  is_balanced: boolean;
  difference: string;
}

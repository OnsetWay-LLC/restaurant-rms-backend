export type PeriodStatus = 'open' | 'closed';

export interface AccSettings {
  id: number;
  fiscal_year_start_month: number | null;
  posting_grace_months: number;
  allow_self_approval: boolean;
  /* ACC-ENT: who carries the salaries expense (CFO setting) */
  payroll_posting_mode: PayrollPostingMode;
  /* manual entries may not touch 1108 / 2105 (mother ↔ branch current) */
  protect_current_accounts: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export type PayrollPostingMode = 'branch' | 'mother';

export interface AccSettingsView {
  is_configured: boolean;
  fiscal_year_start_month: number | null;
  posting_grace_months: number;
  allow_self_approval: boolean;
  payroll_posting_mode: PayrollPostingMode;
  protect_current_accounts: boolean;
  current_fiscal_year: number | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface UpdateAccSettingsRecord {
  fiscal_year_start_month?: number;
  allow_self_approval?: boolean;
  payroll_posting_mode?: PayrollPostingMode;
  protect_current_accounts?: boolean;
}

export interface AccPeriod {
  id: string;
  fiscal_year: number;
  period_number: number;
  start_date: string;
  end_date: string;
  status: PeriodStatus;
  closed_at: Date | null;
  closed_by: string | null;
  reopened_at: Date | null;
  reopened_by: string | null;
  reopen_reason: string | null;
  created_at: Date;
}

/*
 * editable_until / is_locked are computed (grace window), never stored.
 */
export interface AccPeriodView extends AccPeriod {
  editable_until: string;
  is_locked: boolean;
}

export interface FiscalYearView {
  fiscal_year: number;
  start_date: string;
  end_date: string;
  periods: AccPeriodView[];
}

export interface PendingEntryRow {
  id: string;
  entry_number: string;
  status: string;
  entry_date: string;
}

export interface CountRow {
  count: string;
}

/* ----------------------- fiscal year close workflow ------------------ */

export type FiscalYearCloseStatus =
  | 'requested'
  | 'rejected'
  | 'closed'
  | 'reopen_requested'
  | 'reopened'
  | 'cancelled';

export interface FiscalYearCloseRow {
  id: string;
  book_branch_id: string;
  fiscal_year: number;
  status: FiscalYearCloseStatus;
  generation: number;
  requested_by: string | null;
  requested_at: Date | null;
  request_note: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  rejected_by: string | null;
  rejected_at: Date | null;
  reject_reason: string | null;
  closing_entry_id: string | null;
  net_result: string | null;
  accounts_closed: number | null;
  snapshot: FiscalYearSnapshot | null;
  snapshot_hash: string | null;
  reopen_requested_by: string | null;
  reopen_requested_at: Date | null;
  reopen_reason: string | null;
  reopen_approved_by: string | null;
  reopen_approved_at: Date | null;
  reopen_reversal_entry_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FiscalYearSnapshotLine {
  account_id: string;
  code: string;
  statement: 'balance_sheet' | 'income_statement';
  debit: string;
  credit: string;
}

/*
 * The approved picture of a year at its close: income-statement
 * balances before the closing entry and balance-sheet balances after
 * it (the opening balances of the next year, which stay computed from
 * the ledger — no second opening entry).
 */
export interface FiscalYearSnapshot {
  fiscal_year: number;
  book_branch_id: string;
  as_of: string;
  net_result: string;
  balance_sheet_total_debit: string;
  balance_sheet_total_credit: string;
  lines: FiscalYearSnapshotLine[];
}

export interface FiscalYearCloseEventRow {
  id: string;
  close_id: string;
  event_type: string;
  actor_id: string | null;
  occurred_at: Date;
  note: string | null;
  payload: Record<string, unknown> | null;
}

/*
 * Extra facts the posting path gives `assertDatePostable`:
 *  - bookIds: the books the entry touches (needed to see a closed year);
 *  - officialClose: set ONLY by the year-close service while it posts
 *    the closing entry (action 'close', request row `requested`) or
 *    its reversal (action 'reopen', row `reopen_requested`); verified
 *    against the row and the last day of the year.
 */
export interface PostableOptions {
  bookIds?: string[];
  officialClose?: { closeId: string; action: 'close' | 'reopen' };
}

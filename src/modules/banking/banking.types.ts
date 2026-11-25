export interface BankAccountRow {
  id: string;
  branch_id: string;
  bank_name: string;
  account_name: string | null;
  account_number: string;
  iban: string | null;
  swift_bic: string | null;
  currency_code: string;
  gl_account_id: string;
  fee_account_id: string | null;
  interest_account_id: string | null;
  cheques_payable_account_id: string | null;
  is_active: boolean;
  reconciled_through: string | null;
  deactivated_at: Date | null;
  created_at: Date;
}

export interface BankAccountView extends BankAccountRow {
  gl_account_code: string;
  gl_account_name: string;
  pending_items: number;
}

export interface GatewayAccountRow {
  id: string;
  gateway_code: string;
  name: string;
  payment_method_code: string | null;
  bank_account_id: string;
  statement_keyword: string | null;
  settlement_days: number;
  is_active: boolean;
  created_at: Date;
}

export interface CashDepositRow {
  id: string;
  deposit_number: string;
  bank_account_id: string;
  deposit_date: string;
  source_type: 'cash_session' | 'treasury';
  source_account_id: string | null;
  amount: string;
  receipt_no: string;
  notes: string | null;
  status: 'draft' | 'posted' | 'voided';
  journal_entry_id: string | null;
  void_entry_id: string | null;
  idempotency_key: string;
  created_by: string | null;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  void_requested_by: string | null;
  void_requested_at: Date | null;
  void_reason: string | null;
  voided_by: string | null;
  voided_at: Date | null;
}

export interface DepositSourceRow {
  id: string;
  deposit_id: string;
  cash_session_id: string;
  amount: string;
}

export interface CashDepositView extends CashDepositRow {
  sources: DepositSourceRow[];
}

export interface StatementImportRow {
  id: string;
  bank_account_id: string;
  file_name: string;
  file_format: 'csv' | 'mt940' | 'ofx' | 'camt';
  period_start: string;
  period_end: string;
  opening_balance: string | null;
  closing_balance: string | null;
  line_count: number;
  status: 'completed' | 'completed_with_warnings';
  warnings: string[];
  source: string;
  imported_by: string | null;
  created_at: Date;
  voided_at: Date | null;
}

export interface StatementLineRow {
  id: string;
  import_id: string;
  bank_account_id: string;
  line_no: number;
  txn_date: string;
  value_date: string | null;
  description: string | null;
  reference: string | null;
  amount: string;
  running_balance: string | null;
  match_status: 'unmatched' | 'matched' | 'partially_matched';
}

export interface MatchRow {
  id: string;
  statement_line_id: string;
  journal_line_id: string;
  match_method: 'auto_exact' | 'auto_fuzzy' | 'manual' | 'adjustment';
  confidence_score: number;
  status: 'confirmed' | 'suggested' | 'cancelled';
  created_at: Date;
  confirmed_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

export interface UnmatchedItemRow {
  id: string;
  statement_line_id: string;
  bank_account_id: string;
  item_type:
    | 'bank_fee'
    | 'interest'
    | 'unidentified_deposit'
    | 'timing_difference'
    | 'error';
  counter_account_id: string | null;
  resolution_status: 'pending' | 'posting_requested' | 'resolved';
  notes: string | null;
  post_idempotency_key: string | null;
  journal_entry_id: string | null;
  classified_by: string | null;
  classified_at: Date;
  post_requested_by: string | null;
  post_requested_at: Date | null;
  resolved_by: string | null;
  resolved_at: Date | null;
}

export interface MatchRunResult {
  import_id: string;
  threshold: number;
  processed: number;
  matched: number;
  suggested: number;
  ambiguous: number;
  unmatched: number;
}

export interface ReconciliationItem {
  kind: 'deposit_in_transit' | 'outstanding_payment' | 'unrecorded_bank_item';
  date: string;
  amount: string;
  ref: string | null;
  description: string | null;
  journal_line_id?: string;
  statement_line_id?: string;
}

export interface ReconciliationSessionRow {
  id: string;
  report_number: string;
  bank_account_id: string;
  period_start: string;
  period_end: string;
  statement_ending_balance: string;
  book_ending_balance: string;
  adjusted_bank_balance: string;
  adjusted_book_balance: string;
  variance_amount: string;
  items: { items: ReconciliationItem[]; warnings: string[] };
  status: 'draft' | 'approved' | 'superseded' | 'reopened';
  generated_by: string | null;
  generated_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  reopened_by: string | null;
  reopened_at: Date | null;
  reopen_reason: string | null;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export interface ChequeBookRow {
  id: string;
  bank_account_id: string;
  name: string | null;
  series_start_no: string;
  series_end_no: string;
  current_no: string;
  status: 'active' | 'exhausted' | 'cancelled';
  notes: string | null;
  created_at: Date;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

export interface IssuedChequeRow {
  id: string;
  cheque_book_id: string;
  bank_account_id: string;
  cheque_no: string;
  supplier_id: string;
  payment_voucher_id: string;
  invoice_id: string | null;
  amount: string;
  currency_code: string;
  issue_date: string;
  due_date: string;
  is_post_dated: boolean;
  status: 'pending' | 'deposited' | 'cleared' | 'bounced' | 'cancelled';
  issue_entry_id: string | null;
  clear_entry_id: string | null;
  cleared_on: string | null;
  cleared_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  stop_payment_reason: string | null;
  stop_payment_bank_ref: string | null;
  stopped_at: Date | null;
  idempotency_key: string;
  created_at: Date;
}

export interface ChequeHistoryRow {
  id: string;
  cheque_id: string;
  from_status: string | null;
  to_status: string;
  event: string;
  note: string | null;
  journal_entry_id: string | null;
  actor_user_id: string | null;
  created_at: Date;
}

export interface IssuedChequeView extends IssuedChequeRow {
  supplier_name: string | null;
  bank_name: string;
  history: ChequeHistoryRow[];
  /* after a cancel / stop: the supplier payment still has to be voided */
  next_step: 'void_supplier_payment' | null;
}

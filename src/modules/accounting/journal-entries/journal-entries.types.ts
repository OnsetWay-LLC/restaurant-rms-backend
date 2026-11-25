export const JOURNAL_ENTRY_STATUSES = [
  'draft',
  'pending_approval',
  'posted',
  'reversed',
] as const;

export type JournalEntryStatus = (typeof JOURNAL_ENTRY_STATUSES)[number];

export const JOURNAL_ENTRY_TYPES = [
  'manual',
  'inventory',
  'reversal',
  'payroll',
  'advance',
  /* checklist item #7 — receipt / payment vouchers */
  'receipt',
  'payment',
  /* PUR — supplier invoices and credit notes */
  'purchase',
  /* POS — sale invoices */
  'sale',
  /* one opening-balances entry per book (entered by hand) */
  'opening',
  /* fiscal year close: results to retained earnings */
  'closing',
] as const;

export type JournalEntryType = (typeof JOURNAL_ENTRY_TYPES)[number];

export interface JournalEntry {
  id: string;
  entry_number: string;
  entry_date: string;
  period_id: string | null;
  entry_type: JournalEntryType;
  status: JournalEntryStatus;
  description: string | null;
  source_module: string | null;
  source_event_id: string | null;
  total_debit: string;
  total_credit: string;
  reverses_entry_id: string | null;
  reversed_by_entry_id: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  approved_at: Date | null;
  approved_by: string | null;
  rejected_at: Date | null;
  rejected_by: string | null;
  rejection_reason: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  reversed_at: Date | null;
  reversed_by: string | null;
  reversal_reason: string | null;
  /* ACC-FX: a line is in another currency / an old rate was used */
  has_fx: boolean;
  fx_is_stale: boolean;
  /* ACC-ENT: the entity (branch) whose books hold the entry */
  book_branch_id: string;
  /* one operation across books (mother ↔ branch) */
  posting_group_id: string | null;
  /*
   * 4.8 — the ledger is kept in the restaurant currency (added to the
   * API responses).
   */
  currency_code?: string;
}

export interface JournalLine {
  id: string;
  entry_id: string;
  line_no: number;
  account_id: string;
  branch_id: string | null;
  debit: string;
  credit: string;
  description: string | null;
  /*
   * ACC-FX — debit / credit are in the restaurant currency; a line in
   * another currency keeps its own amount, currency and rate (NULL =
   * restaurant currency).
   */
  currency_code: string | null;
  original_debit: string | null;
  original_credit: string | null;
  fx_rate: string | null;
  fx_snapshot_id: string | null;
}

export interface JournalLineView extends JournalLine {
  account_code: string;
  account_name: string;
  branch_name: string | null;
}

export interface JournalEntryDetail extends JournalEntry {
  book_branch_name: string | null;
  reverses_entry_number: string | null;
  reversed_by_entry_number: string | null;
  lines: JournalLineView[];
  /* ACC-ENT: the other entries of the same operation (other books) */
  group_entries: GroupEntryRow[];
}

export interface GroupEntryRow {
  id: string;
  entry_number: string;
  book_branch_id: string;
  book_branch_name: string | null;
}

/*
 * Input line for validation / posting (manual DTO or system events).
 */
export interface PostingLineInput {
  account_id: string;
  branch_id?: string | null;
  debit?: string | number;
  credit?: string | number;
  description?: string | null;
  /* reversal (precomputed_fx): the FX columns of the original line */
  currency_code?: string | null;
  original_debit?: string | null;
  original_credit?: string | null;
  fx_rate?: string | null;
  fx_snapshot_id?: string | null;
}

export interface ValidatedLine {
  line_no: number;
  account_id: string;
  branch_id: string | null;
  debit: string;
  credit: string;
  description: string | null;
  currency_code?: string | null;
  original_debit?: string | null;
  original_credit?: string | null;
  fx_rate?: string | null;
  fx_snapshot_id?: string | null;
}

export interface ValidatedLines {
  lines: ValidatedLine[];
  total: string;
  /* ACC-ENT: the book of each line (from its account) */
  books: string[];
}

/*
 * FR-ACC-004 — input of the central posting service.
 */
export interface PostEntryInput {
  entry_date: string;
  entry_type: JournalEntryType;
  description?: string | null;
  source_module?: string | null;
  source_event_id?: string | null;
  reverses_entry_id?: string | null;
  lines: PostingLineInput[];
  /*
   * ACC-FX — 'branch_currency': each line amount is in the currency of
   * its branch and is converted to the restaurant currency at the rate
   * of entry_date (automatic postings). Default 'base' (manual entries).
   */
  amounts_in?: 'base' | 'branch_currency';
  /* reversal: the lines already carry both amounts and the rate */
  precomputed_fx?: { has_fx: boolean; fx_is_stale: boolean };
  /* reversal of an operation across books: links the reversals */
  posting_group_id?: string | null;
}

export interface PostingAccountRow {
  id: string;
  code: string;
  book_branch_id: string;
  is_active: boolean;
  is_postable: boolean;
}

export interface IdRow {
  id: string;
}

export interface EntryNumberRow {
  id: string;
  entry_number: string;
}

export interface JournalEntryListFilters {
  /* ACC-ENT: books the user may see (null = all) */
  book_branch_ids?: string[] | null;
  book_branch_id?: string;
  status?: JournalEntryStatus;
  entry_type?: JournalEntryType;
  account_id?: string;
  branch_id?: string;
  has_fx?: boolean;
  fx_stale?: boolean;
  from?: string;
  to?: string;
  search?: string;
  limit: number;
  offset: number;
}

export interface CountRow {
  count: string;
}

export interface PaginatedJournalEntries {
  items: JournalEntry[];
  total: number;
  page: number;
  limit: number;
}

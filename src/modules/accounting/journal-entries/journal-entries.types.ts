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
}

export interface JournalLineView extends JournalLine {
  account_code: string;
  account_name: string;
  branch_name: string | null;
}

export interface JournalEntryDetail extends JournalEntry {
  reverses_entry_number: string | null;
  reversed_by_entry_number: string | null;
  lines: JournalLineView[];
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
}

export interface ValidatedLine {
  line_no: number;
  account_id: string;
  branch_id: string | null;
  debit: string;
  credit: string;
  description: string | null;
}

export interface ValidatedLines {
  lines: ValidatedLine[];
  total: string;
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
}

export interface PostingAccountRow {
  id: string;
  code: string;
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
  status?: JournalEntryStatus;
  entry_type?: JournalEntryType;
  account_id?: string;
  branch_id?: string;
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

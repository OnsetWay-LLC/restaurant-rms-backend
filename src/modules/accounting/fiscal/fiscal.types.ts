export type PeriodStatus = 'open' | 'closed';

export interface AccSettings {
  id: number;
  fiscal_year_start_month: number | null;
  posting_grace_months: number;
  allow_self_approval: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface AccSettingsView {
  is_configured: boolean;
  fiscal_year_start_month: number | null;
  posting_grace_months: number;
  allow_self_approval: boolean;
  current_fiscal_year: number | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface UpdateAccSettingsRecord {
  fiscal_year_start_month?: number;
  allow_self_approval?: boolean;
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

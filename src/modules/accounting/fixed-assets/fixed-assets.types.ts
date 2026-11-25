export const DEPRECIATION_METHODS = [
  'straight_line',
  'declining_balance',
] as const;

export type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];

export const ASSET_STATUSES = [
  'active',
  'fully_depreciated',
  'disposal_pending',
  'disposed',
] as const;

export type AssetStatus = (typeof ASSET_STATUSES)[number];

export const DETAIL_POLICIES = ['per_branch', 'per_asset'] as const;

export type DetailPolicy = (typeof DETAIL_POLICIES)[number];

export interface FaSettings {
  id: number;
  depreciation_job_enabled: boolean;
  detail_policy: DetailPolicy;
  job_day: number;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface FaCategory {
  id: string;
  book_branch_id: string;
  code: string;
  name_ar: string;
  name_en: string | null;
  default_method: DepreciationMethod;
  default_life_months: number;
  asset_account_id: string;
  accumulated_account_id: string;
  expense_account_id: string;
  gain_loss_account_id: string | null;
  is_active: boolean;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface FixedAsset {
  id: string;
  asset_number: string;
  branch_id: string;
  category_id: string;
  name: string;
  description: string | null;
  serial_no: string | null;
  reference: string | null;
  acquisition_date: string;
  in_service_date: string;
  acquisition_cost: string;
  salvage_value: string;
  useful_life_months: number;
  depreciation_method: DepreciationMethod;
  declining_factor: string;
  accumulated_depreciation: string;
  status: AssetStatus;
  cost_center_id: string | null;
  acquisition_entry_id: string | null;
  disposed_at: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface FixedAssetView extends FixedAsset {
  category_code: string;
  category_name_ar: string;
  branch_name: string | null;
  book_value: string;
}

export interface ScheduleRowView {
  id: string;
  asset_id: string;
  period_month: string;
  seq: number;
  amount: string;
  accumulated_after: string;
  book_value_after: string;
  status: 'planned' | 'posted' | 'cancelled';
  journal_entry_id: string | null;
  run_id: string | null;
  posted_at: Date | null;
}

export interface FaEventRow {
  id: string;
  asset_id: string;
  event_type: string;
  payload: unknown;
  journal_entry_id: string | null;
  actor_user_id: string | null;
  created_at: Date;
}

export interface DisposalRow {
  id: string;
  asset_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  previous_status: AssetStatus;
  disposal_date: string;
  proceeds: string;
  proceeds_account_id: string | null;
  reason: string | null;
  requested_by: string | null;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  book_value: string | null;
  gain_loss: string | null;
  journal_entry_id: string | null;
}

export interface DisposalView extends DisposalRow {
  asset_number: string;
  asset_name: string;
  branch_id: string;
}

export interface FixedAssetDetail extends FixedAssetView {
  schedule: ScheduleRowView[];
  events: FaEventRow[];
  disposals: DisposalRow[];
}

export interface RunErrorRow {
  branch_id: string | null;
  code: string;
  message: string;
}

export interface DepreciationRunRow {
  id: string;
  period_month: string;
  branch_id: string | null;
  status: 'running' | 'completed' | 'partial' | 'failed';
  triggered_by: 'manual' | 'job';
  assets_count: number;
  entries_count: number;
  total_amount: string;
  errors: RunErrorRow[];
  run_by: string | null;
  started_at: Date;
  finished_at: Date | null;
}

export interface DepreciationPreviewRow {
  asset_id: string;
  asset_number: string;
  name: string;
  branch_id: string;
  amount: string;
}

export interface DepreciationRunResult {
  run: DepreciationRunRow | null;
  dry_run: boolean;
  period_month: string;
  total_amount: string;
  assets_count: number;
  preview: DepreciationPreviewRow[];
}

export interface DueScheduleRow {
  schedule_id: string;
  asset_id: string;
  asset_number: string;
  name: string;
  branch_id: string;
  cost_center_id: string | null;
  amount: string;
  seq: number;
  period_month: string;
  useful_life_months: number;
  expense_account_id: string;
  accumulated_account_id: string;
}

export interface RegisterRow {
  asset_id: string;
  asset_number: string;
  name: string;
  branch_id: string;
  branch_name: string | null;
  category_code: string;
  category_name_ar: string;
  acquisition_date: string;
  status: AssetStatus;
  cost: string;
  accumulated_as_of: string;
  book_value_as_of: string;
}

export interface RegisterReport {
  as_of: string;
  items: RegisterRow[];
  totals: { cost: string; accumulated: string; book_value: string };
}

export interface ForecastRow {
  period_month: string;
  branch_id: string;
  amount: string;
  assets_count: number;
}

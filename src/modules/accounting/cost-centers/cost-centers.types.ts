export type CostCenterStatus = 'active' | 'inactive';

export interface CostCenter {
  id: string;
  branch_id: string | null;
  parent_id: string | null;
  code: string;
  name_ar: string;
  name_en: string | null;
  level_no: number;
  status: CostCenterStatus;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface CostCenterNode extends CostCenter {
  children: CostCenterNode[];
}

export interface CostCenterDefault {
  id: string;
  account_id: string;
  account_code: string;
  account_name: string;
  branch_id: string | null;
  cost_center_id: string;
  cost_center_code: string;
  created_at: Date;
}

export interface LineTag {
  line_no: number;
  line_id: string;
  account_id: string;
  debit: string;
  credit: string;
  cost_center_id: string | null;
  cost_center_code: string | null;
  dimension_1: string | null;
  dimension_2: string | null;
  project_code: string | null;
  source: string | null;
}

export interface EntryTags {
  entry_id: string;
  entry_number: string;
  entry_status: string;
  lines: LineTag[];
}

export interface ReportAccountAmount {
  account_id: string;
  account_code: string;
  account_name: string;
  account_type: 'revenue' | 'expense';
  amount: string;
}

export interface CostCenterReportRow {
  cost_center_id: string | null;
  parent_id: string | null;
  code: string | null;
  name: string;
  level_no: number;
  status: CostCenterStatus | null;
  direct_revenue: string;
  direct_expense: string;
  direct_net: string;
  total_revenue: string;
  total_expense: string;
  total_net: string;
  lines_count: number;
  accounts?: ReportAccountAmount[];
}

export interface CostCenterReport {
  from: string;
  to: string;
  include_children: boolean;
  items: CostCenterReportRow[];
  totals: { revenue: string; expense: string; net: string };
  untagged: { revenue: string; expense: string; net: string };
}

export interface CostCenterLineRow {
  line_id: string;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  account_code: string;
  account_name: string;
  debit: string;
  credit: string;
  cost_center_id: string;
  cost_center_code: string;
}

export interface TagLineInput {
  line_no: number;
  cost_center_id: string | null;
  dimension_1?: string | null;
  dimension_2?: string | null;
  project_code?: string | null;
}

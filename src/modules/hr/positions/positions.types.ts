export interface HrPosition {
  id: string;
  title: string;
  department_id: string | null;
  reports_to_position_id: string | null;
  grade_level: number | null;
  active: boolean;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface CreateHrPositionRecord {
  title: string;
  department_id: string | null;
  reports_to_position_id: string | null;
  grade_level: number | null;
  created_by: string;
}

export interface UpdateHrPositionRecord {
  title?: string;
  department_id?: string | null;
  reports_to_position_id?: string | null;
  grade_level?: number | null;
  active?: boolean;
  updated_by?: string;
  updated_at?: Date;
}

export interface PositionUsage {
  active_employees: number;
  active_children: number;
}

export interface HrPositionListResult {
  items: HrPosition[];
  total: number;
  page: number;
  limit: number;
}

export interface OrgChartEmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  position_id: string;
  employment_status: string;
}

export interface OrgChartEmployee {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  employment_status: string;
}

export interface OrgChartNode {
  id: string;
  title: string;
  department_id: string | null;
  grade_level: number | null;
  employees: OrgChartEmployee[];
  /*
   * FR-HRM-004 — employees in the positions that report directly
   * to this one.
   */
  direct_reports_count: number;
  children: OrgChartNode[];
}

export interface OrgChartResult {
  branch_id: string | null;
  roots: OrgChartNode[];
}

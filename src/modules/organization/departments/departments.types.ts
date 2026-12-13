export interface OrgDepartment {
  id: string;
  branch_id: string | null;
  name: string;
  parent_department_id: string | null;
  manager_employee_id: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface OrgDepartmentView extends OrgDepartment {
  branch_name: string | null;
  parent_department_name: string | null;
  manager_employee_code: string | null;
  manager_full_name: string | null;
}

export interface CreateOrgDepartmentRecord {
  branch_id: string | null;
  name: string;
  parent_department_id: string | null;
  manager_employee_id: string | null;
}

export interface UpdateOrgDepartmentRecord {
  branch_id?: string | null;
  name?: string;
  parent_department_id?: string | null;
  manager_employee_id?: string | null;
  updated_at?: Date;
}

export interface DepartmentListFilters {
  branch_id?: string;
  search?: string;
  status?: 'active' | 'archived' | 'all';
}

export interface DepartmentBranchRow {
  id: string;
  status: string;
}

export interface DepartmentManagerRow {
  id: string;
  branch_id: string;
  employment_status: string;
}

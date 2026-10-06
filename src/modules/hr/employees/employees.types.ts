export type EmploymentStatus =
  'active' | 'on_leave' | 'suspended' | 'terminated';

export const EMPLOYMENT_STATUSES: EmploymentStatus[] = [
  'active',
  'on_leave',
  'suspended',
  'terminated',
];

export type AttendanceMethod = 'biometric' | 'pin' | 'geofenced_mobile';

export const ATTENDANCE_METHODS: AttendanceMethod[] = [
  'biometric',
  'pin',
  'geofenced_mobile',
];

export interface HrEmployee {
  id: string;
  branch_id: string;
  employee_code: string;
  full_name: string;
  national_id: string;
  date_of_birth: string | null;
  gender: string | null;
  nationality: string | null;
  hire_date: string;
  termination_date: string | null;
  employment_status: EmploymentStatus;
  position_id: string | null;
  attendance_method: AttendanceMethod | null;
  social_security_enrolled: boolean;
  bank_name: string | null;
  bank_iban: string | null;
  base_salary: string;
  currency_code: string;
  photo_url: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface HrEmployeeListItem {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  position_id: string | null;
  position_title: string | null;
  employment_status: EmploymentStatus;
  hire_date: string;
}

export interface HrEmployeeListResult {
  items: HrEmployeeListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface HrEmployeeListFilters {
  branch_id?: string;
  employment_status?: EmploymentStatus;
  position_id?: string;
  search?: string;
  limit: number;
  offset: number;
}

export type CreateHrEmployeeRecord = Omit<
  HrEmployee,
  'id' | 'employee_code' | 'created_at' | 'updated_at' | 'updated_by'
>;

export type UpdateHrEmployeeRecord = Partial<
  Omit<HrEmployee, 'id' | 'employee_code' | 'created_at' | 'created_by'>
>;

export interface BranchLookupRow {
  id: string;
  currency_code: string;
  status: string;
}

export interface EmployeeLinkedUser {
  id: string;
  username: string;
  email: string | null;
  full_name: string;
  status: string;
}

export interface EmployeeUserRow extends EmployeeLinkedUser {
  employee_id: string | null;
}

export interface HrEmployeeDetail extends HrEmployee {
  user: EmployeeLinkedUser | null;
}

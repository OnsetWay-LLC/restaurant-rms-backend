export type PayrollStatus =
  'draft' | 'pending_approval' | 'posted' | 'cancelled';

/* G1: an employee left out of a payroll run (no approved monthly sheet) */
export interface PayrollSkippedEmployee {
  employee_id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  sheet_status: string;
  reason: string;
}

export interface PayrollSettings {
  id: number;
  day_divisor: number;
  hours_per_day: string;
  eos_basis: 'base_salary' | 'base_plus_allowances';
  eos_days_per_year: string;
  eos_min_service_months: number;
  eos_prorate_partial_year: boolean;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface EosEmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  hire_date: string;
  termination_date: string | null;
  employment_status: string;
  base_salary: string;
  currency_code: string;
}

export interface EndOfServiceResult {
  employee_id: string;
  employee_code: string;
  full_name: string;
  employment_status: string;
  hire_date: string;
  end_date: string;
  service_days: number;
  service_months: number;
  service_years: string;
  counted_years: string;
  basis: 'base_salary' | 'base_plus_allowances';
  base_salary: string;
  allowances: string;
  basis_amount: string;
  day_value: string;
  days_per_year: string;
  min_service_months: number;
  prorate_partial_year: boolean;
  entitled: boolean;
  amount: string;
  currency_code: string;
}

export interface SocialSecurityRate {
  id: string;
  effective_from: string;
  employee_rate: string;
  employer_rate: string;
  notes: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface PayrollRun {
  id: string;
  period_month: string;
  branch_id: string;
  status: PayrollStatus;
  employee_count: number;
  total_earnings: string;
  total_deductions: string;
  total_gross: string;
  total_employee_ss: string;
  total_employer_ss: string;
  total_advance_deductions: string;
  total_net: string;
  currency_code: string;
  ss_employee_rate: string | null;
  ss_employer_rate: string | null;
  day_divisor: number | null;
  hours_per_day: string | null;
  journal_entry_id: string | null;
  calculated_at: Date | null;
  calculated_by: string | null;
  submitted_at: Date | null;
  submitted_by: string | null;
  approved_at: Date | null;
  approved_by: string | null;
  rejection_reason: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface PayrollComponent {
  code: string;
  type: 'earning' | 'deduction' | 'info';
  label: string;
  amount: string;
  days?: string;
  source_id?: string;
}

export interface PayrollLine {
  id: string;
  payroll_run_id: string;
  employee_id: string;
  branch_id: string;
  payable_days: string;
  base_salary: string;
  allowances_amount: string;
  overtime_amount: string;
  bonus_amount: string;
  attendance_deduction_amount: string;
  penalty_amount: string;
  gross_pay: string;
  social_security_base: string;
  employee_ss: string;
  employer_ss: string;
  advance_deduction_amount: string;
  net_pay: string;
  day_value: string;
  hour_value: string;
  components: PayrollComponent[];
  bank_name: string | null;
  bank_iban: string | null;
  warnings: string[];
  created_at: Date;
}

export interface PayrollLineView extends PayrollLine {
  employee_code: string;
  employee_full_name: string;
  period_month?: string;
}

export interface PayrollEmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  hire_date: string;
  termination_date: string | null;
  employment_status: string;
  base_salary: string;
  currency_code: string;
  social_security_enrolled: boolean;
  bank_name: string | null;
  bank_iban: string | null;
}

export interface SheetRow {
  employee_id: string;
  status: string;
  approved_overtime_minutes: number;
  approved_overtime_weighted_minutes: string;
}

export interface DeductionRow {
  id: string;
  employee_id: string;
  source_type: string;
  days: string;
}

export interface DisciplinaryRow {
  id: string;
  employee_id: string;
  action_type: 'penalty' | 'incentive';
  category: string;
  reason: string;
  amount: string | null;
  days: string | null;
  is_recurring: boolean;
}

export interface ContractAllowanceRow {
  employee_id: string;
  allowances: Record<string, number>;
}

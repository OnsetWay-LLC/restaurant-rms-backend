export type AdvanceStatus =
  | 'pending_manager'
  | 'pending_hr'
  | 'approved'
  | 'disbursed'
  | 'settled'
  | 'rejected'
  | 'cancelled';

export const ADVANCE_STATUSES: AdvanceStatus[] = [
  'pending_manager',
  'pending_hr',
  'approved',
  'disbursed',
  'settled',
  'rejected',
  'cancelled',
];

export type PlanType =
  'installments' | 'single_payment' | 'manual_cash' | 'percent_salary';

export interface AdvanceRequest {
  id: string;
  request_number: string;
  employee_id: string;
  branch_id: string;
  amount: string;
  reason: string;
  needed_by: string | null;
  status: AdvanceStatus;
  plan_type: PlanType | null;
  installments_count: number | null;
  first_due_month: string | null;
  percent_of_salary: string | null;
  percentage_base: 'gross' | 'net' | null;
  eligibility_status: string | null;
  eligibility_reasons: unknown;
  eligibility_override_reason: string | null;
  eligibility_override_by: string | null;
  eligibility_override_at: Date | null;
  remaining_balance: string;
  manager_decided_by: string | null;
  manager_decided_at: Date | null;
  manager_note: string | null;
  hr_decided_by: string | null;
  hr_decided_at: Date | null;
  hr_note: string | null;
  rejection_reason: string | null;
  rejected_by: string | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  disbursement_account_id: string | null;
  disbursement_reference: string | null;
  disbursement_journal_entry_id: string | null;
  disbursed_by: string | null;
  disbursed_at: Date | null;
  settled_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface AdvanceRequestView extends AdvanceRequest {
  employee_code: string;
  employee_full_name: string;
}

export interface RepaymentLine {
  id: string;
  advance_id: string;
  employee_id: string;
  installment_number: number;
  due_month: string;
  expected_amount: string;
  paid_amount: string;
  status: 'upcoming' | 'paid' | 'cancelled';
  payroll_run_id: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface RepaymentTransaction {
  id: string;
  advance_id: string;
  line_id: string | null;
  amount: string;
  source: 'payroll_deduction' | 'manual_cash';
  payroll_run_id: string | null;
  account_id: string | null;
  reference: string | null;
  journal_entry_id: string | null;
  recorded_by: string | null;
  created_at: Date;
}

export interface AdvanceDetail extends AdvanceRequestView {
  lines: RepaymentLine[];
  transactions: RepaymentTransaction[];
}

export interface AdvEmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  branch_id: string;
  employment_status: string;
}

/*
 * Installment due for a payroll month (outstanding = expected − paid).
 */
export interface DueInstallment {
  line_id: string;
  advance_id: string;
  request_number: string;
  employee_id: string;
  installment_number: number;
  due_month: string;
  outstanding: string;
  /* FR-ADV-006: set for a "percent of salary" advance */
  percent_of_salary: string | null;
  percentage_base: 'gross' | 'net' | null;
  advance_remaining: string;
}

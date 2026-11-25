export type LeaveRequestStatus =
  'pending_hr' | 'pending_manager' | 'approved' | 'rejected' | 'cancelled';

export const LEAVE_REQUEST_STATUSES: LeaveRequestStatus[] = [
  'pending_hr',
  'pending_manager',
  'approved',
  'rejected',
  'cancelled',
];

export type LedgerTransactionType =
  | 'allocation'
  | 'manual_adjustment'
  | 'consumption'
  | 'excess_to_salary_deduction'
  | 'unpaid_to_salary_deduction'
  | 'conversion_consumption'
  | 'conversion_to_salary_deduction'
  | 'reversal'
  | 'absence_consumption'
  | 'absence_to_salary_deduction'
  | 'carry_over'
  | 'carry_over_expiry';

export interface LeaveType {
  id: string;
  code: string;
  name: string;
  is_paid: boolean;
  annual_days: string;
  max_consecutive_days: number | null;
  allow_excess_as_deduction: boolean;
  is_conversion_target: boolean;
  counts_weekly_off: boolean;
  carry_over_enabled: boolean;
  carry_over_max_days: string | null;
  carry_over_expiry_months: number;
  is_system: boolean;
  is_active: boolean;
  sort_order: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface LeaveEntitlement {
  id: string;
  employee_id: string;
  leave_type_id: string;
  year: number;
  allocated_days: string;
  used_days: string;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface LeaveBalance {
  leave_type_id: string;
  leave_type_code: string;
  leave_type_name: string;
  is_paid: boolean;
  entitlement_id: string | null;
  year: number;
  allocated_days: string;
  used_days: string;
  available_days: string;
  pending_days: string;
}

export interface LeaveRequest {
  id: string;
  employee_id: string;
  branch_id: string;
  leave_type_id: string;
  start_date: string;
  end_date: string;
  days_count: string;
  covered_days: string;
  excess_days: string;
  reason: string | null;
  status: LeaveRequestStatus;
  hr_decided_by: string | null;
  hr_decided_at: Date | null;
  manager_decided_by: string | null;
  manager_decided_at: Date | null;
  rejection_reason: string | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface LeaveRequestView extends LeaveRequest {
  employee_code: string;
  employee_full_name: string;
  leave_type_code: string;
  leave_type_name: string;
  is_paid: boolean;
}

export interface LedgerLine {
  id: string;
  employee_id: string;
  leave_type_id: string;
  leave_type_name: string;
  year: number;
  transaction_type: LedgerTransactionType;
  amount_days: string;
  balance_after: string;
  reference_type: string | null;
  reference_id: string | null;
  reason: string | null;
  created_by: string | null;
  occurred_at: Date;
}

export interface ShortLeaveRequest {
  id: string;
  employee_id: string;
  branch_id: string;
  request_date: string;
  start_time: string;
  end_time: string;
  minutes: number;
  reason: string | null;
  status: LeaveRequestStatus;
  hr_decided_by: string | null;
  hr_decided_at: Date | null;
  manager_decided_by: string | null;
  manager_decided_at: Date | null;
  rejection_reason: string | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  converted_period: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ShortLeaveRequestView extends ShortLeaveRequest {
  employee_code: string;
  employee_full_name: string;
}

export interface ShortLeavePeriod {
  id: string;
  employee_id: string;
  branch_id: string;
  period_month: string;
  requested_minutes: number;
  carried_in_minutes: number;
  day_minutes: number;
  converted_days: number;
  deducted_from_leave_days: string;
  salary_deduction_days: string;
  carried_out_minutes: number;
  processed_by: string | null;
  processed_at: Date;
}

export interface SalaryDeduction {
  id: string;
  employee_id: string;
  branch_id: string;
  source_type:
    'leave_excess' | 'unpaid_leave' | 'short_leave_conversion' | 'absence';
  source_id: string;
  period_month: string;
  days: string;
  status: 'pending' | 'applied' | 'cancelled';
}

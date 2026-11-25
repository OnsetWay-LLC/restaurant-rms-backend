export type PenaltyType = 'warning' | 'written_warning' | 'salary_deduction';
export type ActionType = 'penalty' | 'incentive';
export type ActionCategory =
  'warning' | 'written_warning' | 'deduction' | 'bonus';
export type ActionStatus =
  'pending_approval' | 'approved' | 'rejected' | 'cancelled';
export type SheetStatus = 'draft' | 'manager_approved' | 'approved';

export interface AbsenceRecord {
  id: string;
  employee_id: string;
  branch_id: string;
  work_date: string;
  shift_assignment_id: string | null;
  leave_type_id: string | null;
  deducted_leave_days: string;
  salary_deduction_days: string;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface AbsenceRecordView extends AbsenceRecord {
  employee_code: string;
  employee_full_name: string;
}

export interface LatenessTier {
  id: string;
  tier_level: number;
  min_occurrences: number;
  penalty_type: PenaltyType;
  penalty_days: string;
  is_active: boolean;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface DisciplinaryAction {
  id: string;
  is_recurring: boolean;
  original_period_month: string | null;
  employee_id: string;
  branch_id: string;
  action_type: ActionType;
  category: ActionCategory;
  reason: string;
  amount: string | null;
  days: string | null;
  period_month: string;
  source: 'manual' | 'lateness_policy';
  lateness_tier_level: number | null;
  lateness_count: number | null;
  status: ActionStatus;
  decided_by: string | null;
  decided_at: Date | null;
  rejection_reason: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface DisciplinaryActionView extends DisciplinaryAction {
  employee_code: string;
  employee_full_name: string;
}

export interface MonthlySheet {
  id: string;
  employee_id: string;
  branch_id: string;
  period_month: string;
  scheduled_days: number;
  worked_days: number;
  net_minutes: number;
  late_days: number;
  late_minutes: number;
  early_leave_minutes: number;
  approved_overtime_minutes: number;
  approved_overtime_weighted_minutes: string;
  absence_days: number;
  paid_leave_days: string;
  unpaid_leave_days: string;
  short_leave_minutes: number;
  incomplete_days: number;
  status: SheetStatus;
  manager_approved_by: string | null;
  manager_approved_at: Date | null;
  hr_approved_by: string | null;
  hr_approved_at: Date | null;
  rejection_reason: string | null;
  /* G1: why a sheet with scheduled days and no day worked was approved */
  zero_work_reason?: string | null;
  generated_by: string | null;
  generated_at: Date;
}

export interface MonthlySheetView extends MonthlySheet {
  employee_code: string;
  employee_full_name: string;
}

export interface SheetTotals {
  scheduled_days: number;
  worked_days: number;
  net_minutes: number;
  late_days: number;
  late_minutes: number;
  early_leave_minutes: number;
  short_leave_minutes: number;
  incomplete_days: number;
  absence_days: number;
  approved_overtime_minutes: number;
  approved_overtime_weighted_minutes: string;
  paid_leave_days: string;
  unpaid_leave_days: string;
}

export interface PendingItems {
  corrections: number;
  overtime: number;
  leaves: number;
  short_leaves: number;
}

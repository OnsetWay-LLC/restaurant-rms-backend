export const CHECK_IN_MODES = ['ip', 'gps', 'ip_or_gps', 'ip_and_gps'] as const;
export type CheckInMode = (typeof CHECK_IN_MODES)[number];

export const PUNCH_DIRECTIONS = [
  'check_in',
  'check_out',
  'break_start',
  'break_end',
] as const;
export type PunchDirection = (typeof PUNCH_DIRECTIONS)[number];

export type BreakType = 'paid' | 'unpaid';
export type DayType = 'normal_day' | 'weekly_off' | 'public_holiday';
export type ApprovalStatus = 'pending_approval' | 'approved' | 'rejected';

export interface BranchSettings {
  branch_id: string;
  check_in_mode: CheckInMode;
  allowed_ips: string[];
  center_lat: string | null;
  center_lng: string | null;
  radius_meters: number;
  accuracy_margin_meters: number;
  late_grace_minutes: number;
  early_leave_grace_minutes: number;
  default_standard_minutes: number;
  weekly_off_days: number[];
  overtime_min_threshold_minutes: number;
  normal_day_multiplier: string;
  weekly_off_multiplier: string;
  public_holiday_multiplier: string;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface AttBranchRow {
  id: string;
  name: string;
  status: string;
  timezone_code: string;
}

export interface ShiftTemplate {
  id: string;
  branch_id: string;
  name: string;
  start_time: string;
  end_time: string;
  days_of_week: number[];
  standard_minutes: number;
  break_type: BreakType;
  break_max_minutes: number | null;
  late_grace_minutes: number | null;
  early_leave_grace_minutes: number | null;
  is_active: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ShiftAssignment {
  id: string;
  employee_id: string;
  branch_id: string;
  shift_template_id: string;
  work_date: string;
  planned_start_at: Date;
  planned_end_at: Date;
  created_by: string | null;
  created_at: Date;
}

export interface ShiftAssignmentView extends ShiftAssignment {
  employee_code: string;
  employee_full_name: string;
  shift_template_name: string;
}

export interface AttEmployeeRow {
  id: string;
  branch_id: string;
  employee_code: string;
  full_name: string;
  employment_status: string;
  termination_date: string | null;
}

export interface CheckIn {
  id: string;
  employee_id: string;
  branch_id: string;
  work_date: string;
  shift_assignment_id: string | null;
  direction: PunchDirection;
  method: 'self_service' | 'correction';
  occurred_at: Date;
  server_received_at: Date;
  client_occurred_at: Date | null;
  verified_by: 'ip' | 'gps' | 'ip_and_gps' | 'correction';
  client_ip: string | null;
  geo_lat: string | null;
  geo_lng: string | null;
  geo_accuracy_meters: number | null;
  distance_meters: number | null;
  client_generated_id: string | null;
  correction_request_id: string | null;
  voided_at: Date | null;
  voided_by_correction_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface CorrectionRequest {
  id: string;
  employee_id: string;
  branch_id: string;
  check_in_id: string | null;
  work_date: string;
  requested_direction: PunchDirection;
  requested_time: Date;
  reason: string;
  status: ApprovalStatus;
  approver_id: string | null;
  decided_at: Date | null;
  rejection_reason: string | null;
  created_check_in_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface CorrectionRequestView extends CorrectionRequest {
  employee_code: string;
  employee_full_name: string;
}

export interface DailySummary {
  id: string;
  employee_id: string;
  branch_id: string;
  work_date: string;
  shift_assignment_id: string | null;
  planned_start_at: Date | null;
  planned_end_at: Date | null;
  first_check_in_at: Date | null;
  last_check_out_at: Date | null;
  standard_minutes: number;
  worked_minutes: number;
  break_minutes: number;
  deducted_break_minutes: number;
  net_minutes: number;
  late_minutes: number;
  early_leave_minutes: number;
  overtime_minutes: number;
  day_type: DayType;
  status: 'computed' | 'flagged_for_review';
  flags: string[];
  leave_request_id: string | null;
  short_leave_minutes: number;
  computed_at: Date;
}

export interface DailySummaryView extends DailySummary {
  employee_code: string;
  employee_full_name: string;
}

export interface OvertimeRecord {
  id: string;
  employee_id: string;
  branch_id: string;
  work_date: string;
  overtime_minutes: number;
  day_type: DayType;
  multiplier: string;
  status: ApprovalStatus;
  approver_id: string | null;
  decided_at: Date | null;
  rejection_reason: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface OvertimeRecordView extends OvertimeRecord {
  employee_code: string;
  employee_full_name: string;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

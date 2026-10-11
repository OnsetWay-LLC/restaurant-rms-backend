export type SwapStatus =
  | 'pending_target_approval'
  | 'pending_manager_approval'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'expired';

export const SWAP_STATUSES: SwapStatus[] = [
  'pending_target_approval',
  'pending_manager_approval',
  'approved',
  'rejected',
  'cancelled',
  'expired',
];

export interface ShiftSwapRequest {
  id: string;
  branch_id: string;
  requester_employee_id: string;
  requester_assignment_id: string;
  target_employee_id: string;
  target_assignment_id: string | null;
  reason: string | null;
  status: SwapStatus;
  expires_at: Date;
  target_decided_at: Date | null;
  manager_decided_by: string | null;
  manager_decided_at: Date | null;
  rejection_reason: string | null;
  rejected_by: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ShiftSwapView extends ShiftSwapRequest {
  requester_code: string;
  requester_name: string;
  target_code: string;
  target_name: string;
  requester_work_date: string;
  requester_start_at: Date;
  requester_end_at: Date;
  requester_shift_name: string;
  target_work_date: string | null;
  target_start_at: Date | null;
  target_end_at: Date | null;
  target_shift_name: string | null;
}

export interface SwapAssignmentRow {
  id: string;
  employee_id: string;
  branch_id: string;
  work_date: string;
  planned_start_at: Date;
  planned_end_at: Date;
}

export interface SwapEmployeeRow {
  id: string;
  branch_id: string;
  employment_status: string;
}

export interface SwapColleagueShift {
  id: string;
  work_date: string;
  planned_start_at: Date;
  planned_end_at: Date;
  shift_name: string | null;
}

export interface SwapCandidate {
  employee_id: string;
  full_name: string;
  employee_code: string;
  position_title: string | null;
  /* already has a shift overlapping mine: can only exchange, not cover */
  busy_at_my_shift: boolean;
  /* their future shifts (next 14 days) I can exchange mine with */
  shifts: SwapColleagueShift[];
}

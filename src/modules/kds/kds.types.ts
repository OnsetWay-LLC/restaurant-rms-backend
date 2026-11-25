export const APP = 'app';

export type ItemStatus =
  'queued' | 'cooking' | 'ready' | 'bumped' | 'void_requested' | 'voided';

/* items that still count as work on a station */
export const LIVE_STATUSES: readonly string[] = [
  'queued',
  'cooking',
  'ready',
  'void_requested',
];

export interface KdsSettingsRow {
  branch_id: string;
  default_target_prep_seconds: number;
  warn_pct: number;
  critical_pct: number;
  rush_threshold: number;
  rush_exit_pct: number;
  recall_window_seconds: number;
  course_auto_hold: boolean;
  auto_fire_delay_seconds: number;
  updated_by: string | null;
  updated_at: Date;
}

export interface StationSettingsRow {
  station_id: string;
  branch_id: string;
  target_prep_seconds: number | null;
  warn_pct: number | null;
  critical_pct: number | null;
  rush_threshold: number | null;
  rush_manual: boolean;
  rush_active: boolean;
  rush_since: Date | null;
  printer_id: string | null;
  fallback_printer_id: string | null;
  updated_by: string | null;
  updated_at: Date;
}

export interface TicketRow {
  id: string;
  branch_id: string;
  order_id: string;
  station_id: string | null;
  send_batch: number | null;
  priority: number;
  target_prep_seconds: number;
  fired_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ItemRow {
  id: string;
  ticket_id: string;
  line_id: string;
  course: number;
  name: string;
  quantity: string;
  status: ItemStatus;
  status_before_bump: string | null;
  fire_status: 'held' | 'fired';
  fired_at: Date | null;
  started_at: Date | null;
  started_by: string | null;
  ready_at: Date | null;
  bumped_at: Date | null;
  bumped_by: string | null;
  recall_count: number;
  void_origin: 'pos' | 'kitchen' | null;
  void_requested_at: Date | null;
  void_requested_by: string | null;
  void_reason: string | null;
  void_confirmed_by: string | null;
  voided_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface CourseRow {
  id: string;
  order_id: string;
  branch_id: string;
  course: number;
  status: 'held' | 'fired' | 'completed' | 'voided';
  fire_mode: string | null;
  fired_at: Date | null;
  fired_by: string | null;
  completed_at: Date | null;
  created_at: Date;
}

export interface EventInput {
  branchId: string;
  orderId: string | null;
  ticketId: string | null;
  itemId: string | null;
  stationId: string | null;
  type: string;
  from?: string | null;
  to?: string | null;
  actor: string | null;
  clientId?: string | null;
  payload?: Record<string, unknown> | null;
}

/* effective colour thresholds for one ticket */
export interface Thresholds {
  target: number;
  warnPct: number;
  criticalPct: number;
}

export type TimerLevel = 'green' | 'yellow' | 'red';

export function timerLevel(
  elapsedSeconds: number,
  t: Thresholds,
): { percent: number; level: TimerLevel } {
  const percent = Math.round((elapsedSeconds / t.target) * 100);
  const level: TimerLevel =
    percent >= t.criticalPct
      ? 'red'
      : percent >= t.warnPct
        ? 'yellow'
        : 'green';

  return { percent, level };
}

export function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

export interface QrSettingsRow {
  branch_id: string;
  qr_enabled: boolean;
  hall_screen_only: boolean;
  order_mode: string;
  /* C2 */
  table_qr_mode: string;
  order_start: string;
  escalation_minutes: number;
  allow_phone_entry: boolean;
  direct_user_id: string | null;
  connectivity_checked: boolean;
  connectivity_checked_at: Date | null;
  connectivity_checked_by: string | null;
  connectivity_note: string | null;
  pager_notice_date: string | null;
  pager_decommission_date: string | null;
  /* Q1: kiosk (self-order screen) */
  kiosk_payments: string[];
  kiosk_idle_seconds: number;
  kiosk_pos_terminal_id: string | null;
  kiosk_user_id: string | null;
  kiosk_card_provider: string;
  kiosk_card_connector_code: string | null;
  kiosk_card_mock_mode: string;
  kiosk_welcome_text: Record<string, string> | null;
  kiosk_start_label: Record<string, string> | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface TableTokenRow {
  table_id: string;
  branch_id: string;
  token: string;
  is_active: boolean;
  regenerated_count: number;
  generated_at: Date;
  generated_by: string | null;
  unbound_at: Date | null;
  unbound_by: string | null;
}

export interface SessionRow {
  id: string;
  branch_id: string;
  table_id: string;
  token: string;
  order_id: string | null;
  status: string;
  opened_at: Date;
  last_seen_at: Date;
  closed_at: Date | null;
  close_reason: string | null;
}

export interface RequestRow {
  id: string;
  branch_id: string;
  table_id: string;
  session_id: string;
  type: string;
  sub_type: string | null;
  note: string | null;
  status: string;
  device_id: string | null;
  press_count: number;
  since: Date;
  assigned_user_id: string | null;
  acknowledged_by: string | null;
  acknowledged_at: Date | null;
  response_seconds: number | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  escalated_at: Date | null;
  is_red: boolean;
  cancel_reason: string | null;
  created_at: Date;
}

export interface AllergyWarning {
  value: string;
  severity: string | null;
}

export interface DraftRow {
  id: string;
  branch_id: string;
  table_id: string;
  session_id: string;
  status: string;
  mode: string | null;
  note: string | null;
  customer_phone: string | null;
  customer_id: string | null;
  allergy_warnings: AllergyWarning[] | null;
  assigned_user_id: string | null;
  submitted_at: Date | null;
  converted_order_id: string | null;
  converted_by: string | null;
  converted_at: Date | null;
  reject_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface DraftModifier {
  group_id: string;
  option_id: string;
  group_name: string;
  name: string;
  price_delta: string;
}

export interface DraftItemRow {
  id: string;
  draft_id: string;
  device_id: string;
  item_id: string;
  name: string;
  names: unknown;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  modifiers: DraftModifier[];
  builder: unknown;
  builder_extra: string;
  /* E8: a meal row (item_id = its first component) */
  combo_id: string | null;
  combo_selection: unknown;
  combo_snapshot: unknown;
  notes: string | null;
  order_line_id: string | null;
  converted_at: Date | null;
  created_at: Date;
}

export interface TrackerRow {
  id: string;
  order_id: string;
  branch_id: string;
  token: string;
  notify_channel: string;
  customer_phone: string | null;
  ready_at: Date | null;
  ready_notified_at: Date | null;
  phone_purged_at: Date | null;
  expires_at: Date;
  created_at: Date;
}

export interface PushSubscriptionRow {
  id: string;
  tracker_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  is_active: boolean;
  failure_count: number;
  last_sent_at: Date | null;
  created_at: Date;
}

export interface NotificationRow {
  id: string;
  branch_id: string;
  kind: string;
  severity: string;
  channel: string;
  delivery_status: string | null;
  target_role: string;
  target_user_id: string | null;
  table_id: string | null;
  request_id: string | null;
  draft_id: string | null;
  order_id: string | null;
  title: string;
  payload: unknown;
  created_at: Date;
  read_at: Date | null;
  read_by: string | null;
}

/* the table behind a QR token / session and the order that occupies it */
export interface TableLite {
  id: string;
  branch_id: string;
  section_id: string;
  code: string;
  status: string;
  is_active: boolean;
  merged_into: string | null;
}

export interface OccupyingOrder {
  id: string;
  branch_id: string;
  daily_no: number;
  status: string;
  responsible_user_id: string;
  customer_id: string | null;
}

/* what every guest endpoint works with once the session token is checked */
export interface SessionContext {
  session: SessionRow;
  table: TableLite;
  order: OccupyingOrder;
}

/*
 * Q1: the same as SessionContext, but the table may have NO open order yet
 * (order === null). Service requests and the menu work like this; drafts need
 * a SessionContext (QrSessionService.requireOrder).
 */
export interface LooseSessionContext {
  session: SessionRow;
  table: TableLite;
  order: OccupyingOrder | null;
}

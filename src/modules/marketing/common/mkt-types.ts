import type {
  AudienceType,
  MessageChannel,
  MessageClass,
  MessageLocale,
  TriggerType,
} from '../marketing.constants';

export interface SettingsRow {
  id: number;
  window_start: string;
  window_end: string;
  blocked_dates: string[];
  freq_cap_count: number;
  freq_cap_hours: number;
  default_throttle_per_minute: number;
  attribution_window_days: number;
  consent_validity_months: number | null;
  channel_costs: Record<string, string>;
  unsubscribe_url_template: string;
  click_url_template: string;
  token_ttl_days: number;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface TemplateRow {
  id: string;
  code: string;
  name: string;
  channel: MessageChannel;
  message_class: MessageClass;
  subject_ar: string | null;
  subject_en: string | null;
  body_ar: string | null;
  body_en: string | null;
  is_active: boolean;
  version: number;
  created_at: Date;
  updated_at: Date | null;
}

export interface CampaignRow {
  id: string;
  name: string;
  channel: MessageChannel;
  fallback_channel: MessageChannel | null;
  status: string;
  audience_type: AudienceType;
  audience_config: Record<string, unknown>;
  template_id: string;
  locale: MessageLocale;
  scheduled_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  pause_reason: string | null;
  throttle_per_minute: number | null;
  send_window_policy: 'defer' | 'reject';
  coupon_code: string | null;
  link_url: string | null;
  control_group_pct: number;
  attribution_window_days: number | null;
  budget_limit: string | null;
  estimated_cost: string;
  actual_cost: string;
  launch_idempotency_key: string | null;
  created_at: Date;
  updated_at: Date | null;
  created_by: string | null;
  approved_by?: string | null;
  approved_at?: Date | null;
}

export interface MessageRow {
  id: string;
  campaign_id: string | null;
  automation_id: string | null;
  enrollment_id: string | null;
  customer_id: string;
  template_id: string;
  locale: MessageLocale;
  channel: MessageChannel;
  fallback_channel: MessageChannel | null;
  switched_from_channel: MessageChannel | null;
  message_class: MessageClass;
  idempotency_key: string;
  status: string;
  is_control: boolean;
  destination: string | null;
  coupon_code: string | null;
  link_url: string | null;
  tracking_token: string;
  rendered_subject: string | null;
  rendered_body: string | null;
  segments_count: number;
  cost_amount: string;
  provider_code: string | null;
  provider_message_id: string | null;
  attempts: number;
  next_attempt_at: Date | null;
  defer_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  opened_at: Date | null;
  clicked_at: Date | null;
  failed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AutomationRow {
  id: string;
  name: string;
  trigger_type: TriggerType;
  trigger_config: Record<string, unknown>;
  channel: MessageChannel;
  fallback_channel: MessageChannel | null;
  template_id: string;
  locale: MessageLocale;
  delay_minutes: number;
  cooldown_days: number;
  coupon_code: string | null;
  link_url: string | null;
  status: string;
  last_evaluated_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface CustomerContact {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  anonymized_at: Date | null;
  merged_into: string | null;
  last_order_at: Date | null;
}

export interface ProviderConfigRow {
  id: string;
  channel: MessageChannel;
  provider_code: string;
  display_name: string;
  is_active: boolean;
  sender_id: string | null;
  credentials_enc: string | null;
  webhook_secret_hash: string | null;
  config: Record<string, unknown>;
  credit_balance: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

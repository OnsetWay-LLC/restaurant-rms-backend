import type { RatingStatus } from './ratings.constants';

export interface RatingSettingsRow {
  branch_id: string;
  enabled: boolean;
  token_valid_days: number;
  auto_link_enabled: boolean;
  low_threshold: number;
  item_low_threshold: number;
  alert_enabled: boolean;
  fraud_max_attempts: number;
  fraud_window_minutes: number;
  dispatch_enabled: boolean;
  dispatch_delay_minutes: number;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface RatingSettingsView extends RatingSettingsRow {
  is_default: boolean;
}

export interface TokenRow {
  id: string;
  order_id: string;
  branch_id: string;
  token: string;
  qr_payload_url: string;
  expires_at: Date;
  delivery_channel: string | null;
  dispatch_status: string;
  dispatched_at: Date | null;
  opened_count: number;
  first_opened_at: Date | null;
  used_at: Date | null;
  created_at: Date;
}

export interface RatingRow {
  id: string;
  order_id: string | null;
  branch_id: string;
  token_id: string | null;
  customer_id: string | null;
  waiter_user_id: string | null;
  order_type: string | null;
  source_channel: string;
  external_ref: string | null;
  external_order_ref: string | null;
  verified_purchase: boolean;
  overall_rating: number;
  food_rating: number | null;
  service_rating: number | null;
  ambiance_rating: number | null;
  waiter_rating: number | null;
  comment: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  status: RatingStatus;
  fraud_score: number;
  ip_address: string | null;
  device_fingerprint: string | null;
  moderation_reason: string | null;
  moderated_by: string | null;
  moderated_at: Date | null;
  response_text: string | null;
  responded_by: string | null;
  responded_at: Date | null;
  entered_by: string | null;
  rated_at: Date;
  server_received_at: Date;
  submitted_at: Date;
}

export interface ItemRatingRow {
  id: string;
  rating_id: string;
  item_id: string | null;
  item_name: string;
  external_item_ref: string | null;
  order_line_id: string | null;
  rating: number;
  comment: string | null;
  created_at: Date;
}

/* who is submitting and from where; the order is already resolved by the caller */
export interface SubmitContext {
  order_id: string;
  source_channel: string;
  token_id: string | null;
  customer_id: string | null;
  entered_by: string | null;
  ip: string | null;
}

export interface SubmitResult {
  ok: true;
  rating_id: string;
  verified_purchase: boolean;
}

export interface RatingForm {
  order_id: string;
  order_no: number;
  business_date: string;
  branch_name: string;
  order_type: string;
  waiter_visible: boolean;
  items: { item_id: string; name: string; quantity: string }[];
  expires_at: Date;
  comment_max: number;
  token: string;
}

export interface LinkView {
  order_id: string;
  token: string;
  url: string;
  qr_payload_url: string;
  expires_at: Date;
  expired: boolean;
  used: boolean;
  dispatch_status: string;
}

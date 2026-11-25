import type { MessageChannel } from '../marketing/marketing.constants';

import type {
  GeoPurpose,
  PaidChannel,
  SubscriberSource,
} from './geo.constants';

export interface GeoSettingsRow {
  id: number;
  enabled: boolean;
  default_radius_m: number;
  min_accuracy_m: number;
  offer_cooldown_minutes: number;
  subscriber_cooldown_minutes: number;
  daily_cap_per_subscriber: number;
  daily_cap_paid_messages: number;
  min_ping_interval_seconds: number;
  paid_channel_order: PaidChannel[];
  require_phone_verification: boolean;
  respect_quiet_hours: boolean;
  ping_retention_days: number;
  public_base_url: string | null;
  optout_url_template: string;
  wallet_mock_enabled: boolean;
  pass_org_name: string | null;
  pass_description: string;
  pass_brand_color: string;
  pass_text_color: string;
  pass_validity_days: number;
  updated_at: Date | null;
  updated_by: string | null;
}

/* a branch fence with the branch coordinates already merged in */
export interface FenceView {
  branch_id: string;
  code: string;
  name: string;
  latitude: string | null;
  longitude: string | null;
  radius_m: number | null;
  is_active: boolean;
  phone: string | null;
  address: string | null;
  website: string | null;
  has_override_coordinates: boolean;
}

/* a fence that can be used (coordinates known) */
export interface ActiveFence {
  branch_id: string;
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  phone: string | null;
  address: string | null;
  website: string | null;
}

export interface ConsentTextRow {
  id: string;
  purpose: GeoPurpose;
  version: number;
  text_ar: string;
  text_en: string;
  text_hash: string;
  is_current: boolean;
  published_at: Date;
  created_by: string | null;
}

export interface SubscriberRow {
  id: string;
  token_hash: string;
  customer_id: string | null;
  phone: string | null;
  phone_verified: boolean;
  email: string | null;
  display_name: string | null;
  locale: 'ar' | 'en';
  branch_id: string | null;
  table_id: string | null;
  source: SubscriberSource;
  created_at: Date;
  last_seen_at: Date;
  last_ping_at: Date | null;
  erased_at: Date | null;
}

export interface GeoConsentRow {
  id: string;
  seq: string;
  subscriber_id: string;
  purpose: GeoPurpose;
  status: 'granted' | 'withdrawn';
  text_version: number | null;
  text_hash: string | null;
  source: string;
  ip_address: string | null;
  user_agent: string | null;
  recorded_at: Date;
}

export interface PurposeState {
  purpose: GeoPurpose;
  granted: boolean;
  text_version: number | null;
  recorded_at: Date | null;
}

export interface OfferRow {
  id: string;
  code: string;
  name: string;
  title_ar: string;
  title_en: string;
  body_ar: string;
  body_en: string;
  branch_id: string | null;
  coupon_code: string | null;
  link_url: string | null;
  radius_m: number | null;
  valid_from: Date | null;
  valid_to: Date | null;
  days_of_week: number[] | null;
  time_from: string | null;
  time_to: string | null;
  channels: string[];
  priority: number;
  cooldown_minutes: number | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface PublicOffer {
  id: string;
  code: string;
  title: string;
  body: string;
  coupon_code: string | null;
  link_url: string | null;
  valid_to: Date | null;
}

export interface DeliveryOutcome {
  channel: 'inline' | PaidChannel;
  status: string;
  error_code: string | null;
}

export interface PingResponse {
  result: string;
  ping_id: string | null;
  retry_after_seconds: number | null;
  branch: { code: string; name: string; distance_m: number } | null;
  offer: PublicOffer | null;
  delivered: DeliveryOutcome[];
}

export interface SendOutcome {
  ok: boolean;
  status: 'sent' | 'delivered' | 'failed';
  provider_code: string | null;
  provider_message_id: string | null;
  error_code: string | null;
  retryable: boolean;
  auth_error: boolean;
}

export interface WalletConfigRow {
  kind: 'apple' | 'google';
  is_enabled: boolean;
  settings: Record<string, unknown>;
  credentials_enc: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export type GeoChannel = MessageChannel;

export type PassStatus = 'active' | 'voided';

/* one issued wallet pass (mkt_geo_passes) */
export interface PassRow {
  id: string;
  subscriber_id: string;
  offer_id: string | null;
  branch_id: string | null;
  platform: 'apple' | 'google';
  serial: string;
  mode: 'real' | 'mock';
  expires_at: Date | null;
  issued_at: Date;
  status: PassStatus;
  void_reason: string | null;
  voided_at: Date | null;
  locale: 'ar' | 'en';
  pass_type_id: string | null;
  external_id: string | null;
  version: number;
  updated_at: Date;
  google_sync_status: string | null;
  google_sync_error: string | null;
  google_synced_at: Date | null;
}

export type WalletAssetKind = 'logo' | 'icon' | 'strip';

export interface WalletAssetRow {
  kind: WalletAssetKind;
  file_path: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  uploaded_at: Date;
  uploaded_by: string | null;
}

import type { PodKind, PodPolicy } from './map.constants';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
  city: string | null;
  area: string | null;
  country: string | null;
  /* 0..1 */
  confidence: number;
}

export interface MatrixCell {
  distance_m: number;
  duration_s: number;
}

export interface MapSettingsRow {
  id: number;
  primary_provider: string;
  fallback_provider: string | null;
  geocode_daily_quota: number;
  routing_daily_quota: number;
  geocode_cache_days: number;
  country_default: string;
  detour_factor: string;
  avg_speed_kmh: string;
  ping_interval_seconds: number;
  stale_after_seconds: number;
  require_driver_consent: boolean;
  location_retention_days: number;
  trail_retention_days: number;
  tracking_link_ttl_minutes: number;
  tracking_link_max_hours: number;
  pod_default_policy: PodPolicy;
  otp_ttl_minutes: number;
  otp_length: number;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface DriverLocationRow {
  id: string;
  driver_id: string;
  branch_id: string | null;
  delivery_order_id: string | null;
  client_generated_id: string;
  lat: string;
  lng: string;
  heading: string | null;
  speed_kmh: string | null;
  accuracy_m: string | null;
  recorded_at: Date;
  received_at: Date;
}

export interface TrackingLinkRow {
  id: string;
  token: string;
  delivery_order_id: string;
  branch_id: string;
  driver_id: string | null;
  order_ref: string | null;
  status: string;
  dest_lat: string | null;
  dest_lng: string | null;
  created_at: Date;
  expires_at: Date;
  ends_at: Date | null;
  created_by: string | null;
}

export interface DeliveryProofRow {
  id: string;
  delivery_order_id: string;
  branch_id: string;
  driver_id: string | null;
  kind: PodKind;
  file_path: string | null;
  file_name: string | null;
  mime: string | null;
  size_bytes: number | null;
  recipient_name: string | null;
  lat: string | null;
  lng: string | null;
  idempotency_key: string | null;
  captured_at: Date;
  created_by: string | null;
}

export interface UploadedMapFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

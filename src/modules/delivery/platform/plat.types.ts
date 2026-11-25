export const ADAPTER_CODES = [
  'generic',
  'talabat',
  'careem',
  'custom_aggregator_1',
] as const;
export type AdapterCode = (typeof ADAPTER_CODES)[number];

export const VERIFY_MODES = [
  'hmac_sha256_hex',
  'hmac_sha256_base64',
  'shared_token',
  'bearer_token',
] as const;
export type VerifyMode = (typeof VERIFY_MODES)[number];

export const AUTH_MODES = [
  'none',
  'bearer',
  'api_key_header',
  'basic',
  'oauth_client_credentials',
] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const OUT_ACTIONS = [
  'accept',
  'reject',
  'ready',
  'dispatched',
  'cancel',
  'menu_availability',
  'menu_push',
] as const;
export type OutAction = (typeof OUT_ACTIONS)[number];

export const QUEUE_STATUSES = [
  'pending',
  'sending',
  'sent',
  'skipped',
  'dead_letter',
  'discarded',
] as const;

/* dot paths into the platform payload; arrays of paths are joined with a space */
export interface PathMap {
  event_type?: string;
  event_map?: Record<string, string>;
  order_root?: string;
  id?: string;
  store_id?: string;
  placed_at?: string;
  order_type?: string;
  pickup_values?: string[];
  collection?: string;
  restaurant_collects_values?: string[];
  provider_collects_values?: string[];
  customer_name?: string[];
  customer_phone?: string;
  address?: string[];
  items?: string;
  item_code?: string;
  item_name?: string;
  item_qty?: string;
  item_price?: string;
  tax?: string;
  delivery_fee?: string;
  discount?: string;
  promo_code?: string;
  reason?: string;
  party?: string;
  status?: string;
  status_map?: Record<string, string>;
  rating_order?: string;
  rating_comment?: string;
  rating_items?: string;
  rating_item_code?: string;
  rating_item_name?: string;
  rating_item_stars?: string;
  rating_item_comment?: string;
}

export interface ActionSpec {
  method: 'POST' | 'PUT' | 'PATCH';
  /* placeholders: {order_id} {store_id} */
  path: string;
  /*
   * placeholders: {reason} {prep} {now} {order_id} {store_id}; a value that is
   * exactly "{items}" is replaced by the menu item list (menu actions).
   */
  body: Record<string, unknown>;
  /* menu actions: names of the fields of one item in the platform payload */
  item_fields?: {
    code: string;
    available: string;
    price?: string;
    name?: string;
  };
}

export type ActionSpecs = Partial<Record<OutAction, ActionSpec>>;

export interface ProviderConfigRow {
  provider_id: string;
  adapter: AdapterCode;
  display_name: string | null;
  enabled: boolean;
  environment: 'sandbox' | 'production';
  base_url: string | null;
  auth_mode: AuthMode;
  api_key_header_name: string | null;
  token_url: string | null;
  client_id: string | null;
  verify_mode: VerifyMode;
  signature_header: string;
  event_id_path: string | null;
  path_map: PathMap;
  endpoints: ActionSpecs;
  timeout_ms: number;
  max_retries: number;
  menu_sync_enabled: boolean;
  menu_sync_interval_minutes: number;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface NormalizedRating {
  order_stars: number | null;
  comment: string | null;
  rated_at: Date;
  items: {
    code: string;
    name: string | null;
    stars: number;
    comment: string | null;
  }[];
}

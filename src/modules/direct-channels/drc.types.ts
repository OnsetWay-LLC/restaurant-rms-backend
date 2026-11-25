import type { CustomerChannel, CustomerOrderType } from './drc.constants';

export interface DrcSessionContext {
  id: string;
  kind: 'guest' | 'customer';
  customer_id: string | null;
  channel: CustomerChannel;
}

export interface DrcRequest {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  drcSession?: DrcSessionContext;
}

export interface BranchSettingsRow {
  branch_id: string;
  online_enabled: boolean;
  accept_delivery: boolean;
  accept_pickup: boolean;
  accept_dine_in: boolean;
  accept_scheduled: boolean;
  min_prep_minutes: number;
  schedule_max_days: number;
  cod_enabled: boolean;
  cod_max_amount: string | null;
  online_payment_enabled: boolean;
  guest_checkout_enabled: boolean;
  require_allergen_ack: boolean;
  allergen_notice: Record<string, string> | null;
  pos_terminal_id: string | null;
  pos_user_id: string | null;
  auto_send_to_kitchen: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface BranchLite {
  id: string;
  code: string;
  name: string;
  status: string;
  currency_code: string;
  timezone_code: string;
  country_code: string;
  sales_channels: string[] | null;
  latitude: string | null;
  longitude: string | null;
}

export interface CartRow {
  id: string;
  session_id: string;
  branch_id: string | null;
  order_type: CustomerOrderType;
  address_id: string | null;
  address: AddressInput | null;
  scheduled_for: Date | null;
  coupon_code: string | null;
  notes: string | null;
  status: string;
}

export interface CartLineRow {
  id: string;
  cart_id: string;
  item_id: string;
  quantity: string;
  modifiers: { group_id: string; option_id: string }[];
  notes: string | null;
  created_at: Date;
}

export interface AddressInput {
  label?: string;
  line1: string;
  line2?: string | null;
  city?: string | null;
  area?: string | null;
  building?: string | null;
  notes?: string | null;
  latitude: number;
  longitude: number;
}

export interface AddressRow {
  id: string;
  customer_id: string;
  label: string;
  line1: string;
  line2: string | null;
  city: string | null;
  area: string | null;
  building: string | null;
  notes: string | null;
  latitude: string | null;
  longitude: string | null;
  is_default: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface QuoteIssue {
  code: string;
  message: string;
  line_id?: string;
  item_id?: string;
  [key: string]: unknown;
}

export interface QuoteLine {
  line_id: string;
  item_id: string;
  name: string;
  names: Record<string, string>;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  line_total: string;
  modifiers: {
    group_id: string;
    option_id: string;
    name: string;
    price_delta: string;
  }[];
  notes: string | null;
  image_url: string | null;
  allergens: string[];
  available: boolean;
  /* N8_MISC: set on a combo line (item_id is its first component) */
  combo?: {
    combo_id: string;
    components: {
      slot_id: string;
      item_id: string;
      name: string;
      price_delta: string;
    }[];
  };
}

export interface Quote {
  branch: { id: string; code: string; name: string } | null;
  order_type: CustomerOrderType;
  channel: string;
  currency_code: string | null;
  scheduled_for: Date | null;
  lines: QuoteLine[];
  subtotal: string;
  discount_total: string;
  delivery_fee: string;
  delivery_fee_discount: string;
  total: string;
  applied_promotions: {
    code: string;
    name_ar: string;
    name_en: string | null;
    total_discount: string;
  }[];
  coupon: { code: string; valid: boolean; reason_code: string | null } | null;
  delivery: {
    zone_id: string;
    zone_name: string;
    eta_minutes: number | null;
    min_order_amount: string;
    below_min_order: boolean;
    amount_missing: string | null;
  } | null;
  needs_address: boolean;
  allergens: string[];
  payment_options: {
    cod: {
      available: boolean;
      reason: string | null;
      max_amount: string | null;
    };
    online: { available: boolean; reason: string | null };
  };
  issues: QuoteIssue[];
  warnings: string[];
  quote_hash: string;
}

export const SALES_CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

export type SalesChannel = (typeof SALES_CHANNELS)[number];

export interface ChannelPrice {
  item_id: string;
  channel: SalesChannel;
  price: string;
  updated_at: Date | null;
}

export interface BranchPrice {
  item_id: string;
  branch_id: string;
  branch_name: string;
  currency_code: string;
  channel: SalesChannel;
  price: string;
  updated_at: Date | null;
}

export type PriceSource =
  | 'branch_override'
  | 'channel'
  | 'base'
  | 'currency'
  | 'open_price'
  /*
   * 0.2 — no price in the branch currency: not sold in that branch.
   */
  | 'missing';

export interface EffectivePrice {
  item_id: string;
  branch_id: string;
  channel: SalesChannel;
  currency_code: string;
  is_open_price: boolean;
  price: string | null;
  min_amount: string | null;
  max_amount: string | null;
  source: PriceSource;
}

export interface ItemPrices {
  item_id: string;
  is_open_price: boolean;
  base_price: string;
  base_currency: string;
  /*
   * 0.2 — { currency: price } for the other currencies of the branches.
   */
  currency_prices: Record<string, string>;
  missing_currencies: string[];
  channels: {
    channel: SalesChannel;
    price: string | null;
    effective_price: string;
  }[];
  branch_overrides: BranchPrice[];
}

/*
 * 2.13 — GET /menu/branch-prices: every item of a branch with its price
 * on each channel, in one request.
 */
export interface BranchPriceRow {
  item_id: string;
  item_name: string;
  item_names: Record<string, string>;
  category_id: string;
  status: string;
  is_open_price: boolean;
  base_price: string;
  /* the item price in the branch currency (other-currency branches) */
  currency_price: string | null;
  channels: {
    channel: SalesChannel;
    enabled: boolean;
    channel_price: string | null;
    branch_price: string | null;
    effective_price: string | null;
    source: PriceSource;
  }[];
}

export interface BranchPriceList {
  branch_id: string;
  currency_code: string;
  base_currency: string;
  items: BranchPriceRow[];
}

export interface AvailabilityWindow {
  id: string;
  item_id: string;
  /*
   * 2.6 — null = the general schedule; a branch's own schedule wins.
   */
  branch_id: string | null;
  day_of_week: number;
  start_time: string;
  end_time: string;
  crosses_midnight: boolean;
}

export interface Suspension {
  id: string;
  item_id: string;
  branch_id: string;
  reason: string | null;
  started_at: Date;
  started_by: string;
  auto_reset_at: Date | null;
  ended_at: Date | null;
  ended_by: string | null;
  end_reason: 'manual' | 'auto' | null;
  /*
   * 2.8 — manual (a person) or auto (Auto 86: an ingredient ran out).
   */
  source: 'manual' | 'auto';
  auto_missing: { inventory_item_id: string; item_name: string }[] | null;
}

export interface SuspensionView extends Suspension {
  item_name: string;
  branch_name: string;
}

export interface ItemAvailability {
  item_id: string;
  branch_id: string;
  available: boolean;
  reason:
    | 'item_not_active'
    | 'other_branch'
    | 'suspended'
    | 'outside_schedule'
    /*
     * Checklist item #16 (2026-10-26) — a combo with a required slot
     * (min_select >= 1) whose items are all unavailable.
     */
    | 'component_unavailable'
    | null;
  local_time: string;
  local_day_of_week: number;
  suspension: Suspension | null;
  today_windows: {
    start_time: string;
    end_time: string;
    crosses_midnight: boolean;
  }[];
}

export interface ItemTaxGroups {
  item_id: string;
  default_tax_group_code: string | null;
  /*
   * From the category (or its nearest parent) — used when the item has
   * no group of its own (decision 2026-10-13).
   */
  category_tax_group_code: string | null;
  channels: {
    channel: SalesChannel;
    tax_group_code: string | null;
    effective_tax_group_code: string | null;
  }[];
}

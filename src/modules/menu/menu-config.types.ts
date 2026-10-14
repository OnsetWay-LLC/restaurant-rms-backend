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
  channel: SalesChannel;
  price: string;
  updated_at: Date | null;
}

export type PriceSource = 'branch_override' | 'channel' | 'base' | 'open_price';

export interface EffectivePrice {
  item_id: string;
  branch_id: string;
  channel: SalesChannel;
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
  channels: {
    channel: SalesChannel;
    price: string | null;
    effective_price: string;
  }[];
  branch_overrides: BranchPrice[];
}

export interface AvailabilityWindow {
  id: string;
  item_id: string;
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

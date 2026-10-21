export const SCOPE_TYPES = [
  'provider',
  'branch',
  'category',
  'menu_item',
  'order_type',
] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

export const CALC_TYPES = [
  'percentage',
  'fixed_amount',
  'tiered',
  'hybrid',
] as const;
export type CalcType = (typeof CALC_TYPES)[number];

export const COMMISSION_BASES = [
  'net_before_tax',
  'gross_after_tax',
  'including_delivery_fee',
  'after_promotions',
] as const;
export type CommissionBase = (typeof COMMISSION_BASES)[number];

/* platform order types (scope order_type) */
export const ORDER_TYPES = ['delivery', 'pickup'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export const FEE_TYPES = [
  'delivery_fee',
  'promo_discount',
  'service_fee',
  'packaging_fee',
  'small_order_fee',
  'driver_tip',
] as const;
export type FeeType = (typeof FEE_TYPES)[number];

export const BEARERS = [
  'restaurant',
  'provider',
  'customer',
  'shared',
] as const;
export type Bearer = (typeof BEARERS)[number];

export interface CommissionTier {
  /* upper bound, inclusive; null = no limit */
  up_to: number | null;
  type: 'fixed' | 'percent';
  value: number;
}

export interface CommissionRule {
  id: string;
  provider_id: string;
  name: string | null;
  scope_type: ScopeType;
  scope_id: string | null;
  scope_value: string | null;
  calc_type: CalcType;
  rate_percent: string | null;
  fixed_amount: string | null;
  tiers: CommissionTier[];
  commission_base: CommissionBase;
  cap_amount: string | null;
  priority: number;
  effective_from: string;
  effective_to: string | null;
  is_active: boolean;
  notes: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface CommissionRuleView extends CommissionRule {
  /* branch, category or item name (null for provider / order_type) */
  scope_label: string | null;
}

export interface FeePolicy {
  id: string;
  provider_id: string;
  fee_type: FeeType;
  bearer: Bearer;
  restaurant_share_percent: string | null;
  campaign_code: string | null;
  campaign_name: string | null;
  effective_from: string;
  effective_to: string | null;
  is_active: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface SimulationLine {
  line_no: number;
  menu_item_id: string | null;
  category_id: string | null;
  amount: string;
  base: string;
  rule: {
    id: string;
    name: string | null;
    scope_type: ScopeType;
    calc_type: CalcType;
    commission_base: CommissionBase;
    priority: number;
  } | null;
  /* why this rule won (or why none applies) */
  reason: string;
}

export interface SimulationGroup {
  rule_id: string;
  line_nos: number[];
  base: string;
  commission: string;
  cap_applied: boolean;
  capped_amount: string | null;
}

export interface SimulationFeeLine {
  fee_type: FeeType;
  amount: string;
  bearer: Bearer | null;
  restaurant_amount: string;
  provider_amount: string;
  customer_amount: string;
  policy: {
    id: string;
    campaign_code: string | null;
    campaign_name: string | null;
  } | null;
}

export interface CommissionSimulation {
  provider_id: string;
  branch_id: string | null;
  order_type: OrderType;
  date: string;
  currency_code: string;
  items_total: string;
  lines: SimulationLine[];
  groups: SimulationGroup[];
  expected_commission: string;
  fee_lines: SimulationFeeLine[];
  restaurant_fee_share: string;
  /* items_total − commission − the restaurant share of discounts and fees */
  expected_net_payout: string;
  warnings: string[];
}

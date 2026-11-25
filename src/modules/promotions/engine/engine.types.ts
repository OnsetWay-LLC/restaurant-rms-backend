/*
 * PRM rules engine — shared types. The engine itself (engine.ts) is pure:
 * it gets compiled promotion definitions, a cart and a context, and returns
 * the decision. No database, no clock, no randomness: the same input always
 * gives the same output (NFR-PRM-04).
 */

export const PROMO_TYPES = [
  'percentage_discount',
  'fixed_amount_discount',
  'fixed_price',
  'bogo',
  'cross_item',
  'second_item_discount',
  'tiered_discount',
  'free_gift',
  'free_delivery',
  'loyalty_multiplier',
  'coupon',
  'bundle',
  'combo',
] as const;

export type PromoType = (typeof PROMO_TYPES)[number];

export const BENEFIT_TYPES = [
  'percentage_discount',
  'fixed_amount_discount',
  'fixed_price',
  'free_item',
  'free_delivery',
  'points_multiplier',
  'bonus_points',
  'bogo',
  'cross_item',
  'second_item_discount',
] as const;

export type BenefitType = (typeof BENEFIT_TYPES)[number];

export const CONDITION_TYPES = [
  'cart_subtotal',
  'cart_item_count',
  'item_in_cart',
  'category_in_cart',
  'item_quantity',
  'channel',
  'branch',
  'order_type',
  'day_of_week',
  'time_range',
  'date_range',
  'customer_segment',
  'customer_first_order',
  'payment_method',
  'coupon_code',
  'loyalty_tier',
] as const;

export type ConditionType = (typeof CONDITION_TYPES)[number];

export const CONDITION_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'between',
] as const;

export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export type ExclusivityMode =
  'stackable' | 'exclusive_in_group' | 'exclusive_global';

export interface ItemTarget {
  item_ids?: string[];
  category_ids?: string[];
}

export interface ConditionValueObject {
  from?: string;
  to?: string;
  min?: string;
  max?: string;
  item_ids?: string[];
  category_ids?: string[];
  min_qty?: number;
  item_id?: string;
  quantity?: number;
}

export type ConditionValue =
  string | number | boolean | string[] | number[] | ConditionValueObject;

export interface ConditionLeaf {
  type: ConditionType;
  operator?: ConditionOperator;
  value?: ConditionValue;
}

export interface ConditionGroup {
  op: 'and' | 'or' | 'not';
  children: ConditionNode[];
}

export type ConditionNode = ConditionLeaf | ConditionGroup;

export function isConditionGroup(node: ConditionNode): node is ConditionGroup {
  return (node as ConditionGroup).op !== undefined;
}

export interface BenefitParams {
  buy_qty?: number;
  get_qty?: number;
  buy_scope?: ItemTarget;
  get_scope?: ItemTarget;
  get_discount_percent?: string;
  selection?: 'cheapest' | 'most_expensive' | 'same_item' | 'customer_choice';
  max_repeats?: number;
  trigger_scope?: ItemTarget;
  trigger_min_qty?: number;
  grant_scope?: ItemTarget;
  grant_qty?: number;
  group_size?: number;
  discounted_qty_per_group?: number;
  policy?: 'cheapest_matched' | 'most_expensive_matched';
  max_covered_fee?: string;
  quantity?: number;
}

export interface BenefitDef {
  benefit_type: BenefitType;
  scope: 'order' | 'item' | 'category';
  value_numeric: string;
  max_discount_amount: string | null;
  max_applications_per_order: number;
  target_items: ItemTarget | null;
  params: BenefitParams | null;
}

export interface RuleDef {
  id: string;
  rule_priority: number;
  label: string | null;
  conditions: ConditionNode | null;
  benefits: BenefitDef[];
}

export interface TierDef {
  tier_no: number;
  min_amount: string;
  benefit_type:
    'percentage_discount' | 'fixed_amount_discount' | 'free_delivery';
  value_numeric: string;
  basis: 'subtotal' | 'eligible_items_subtotal';
}

export interface SlotItemDef {
  item_id: string;
  upcharge: string;
}

export interface SlotDef {
  slot_no: number;
  name_ar: string;
  name_en: string | null;
  required_qty: number;
  is_mandatory: boolean;
  items: SlotItemDef[];
}

export interface WindowDef {
  day_of_week: number;
  start: string;
  end: string;
}

export interface CustomerScopeDef {
  type:
    | 'customer_segment'
    | 'is_first_order'
    | 'loyalty_tier'
    | 'has_birthday_within_days'
    | 'lifetime_spend_gte'
    | 'specific_customer';
  value: string | number | boolean | string[];
}

export interface LimitDef {
  limit_type:
    | 'max_total_redemptions'
    | 'max_redemptions_per_customer'
    | 'max_redemptions_per_customer_per_day'
    | 'max_redemptions_per_day'
    | 'max_redemptions_per_branch'
    | 'min_order_amount'
    | 'max_order_amount'
    | 'min_items_count'
    | 'budget_amount'
    | 'max_total_discount_amount';
  limit_value: string;
}

export interface PromoParams {
  eligible_items?: ItemTarget;
  bundle_price?: string;
  max_applications?: number;
  hint_threshold?: string;
  no_limits_confirmed?: boolean;
}

export interface PromoDef {
  id: string;
  code: string;
  version_no: number;
  name_ar: string;
  name_en: string | null;
  promo_type: PromoType;
  status: string;
  priority: number;
  exclusivity: ExclusivityMode;
  stacking_group_code: string | null;
  apply_on: 'item' | 'order';
  stack_basis: 'original' | 'post_discount';
  valid_from: string | null;
  valid_to: string | null;
  created_at: string;
  requires_coupon: boolean;
  params: PromoParams;
  rules: RuleDef[];
  tiers: TierDef[];
  slots: SlotDef[];
  all_channels: boolean;
  channels: string[];
  all_branches: boolean;
  branch_ids: string[];
  excluded_branch_ids: string[];
  windows: WindowDef[];
  excluded_dates: string[];
  customer_scopes: CustomerScopeDef[];
  limits: LimitDef[];
  conflicts: { promotion_id: string; resolution: ConflictResolution }[];
}

export type ConflictResolution =
  'block_both' | 'prefer_first' | 'prefer_higher_value';

/* ------------------------------ input ------------------------------ */

export interface EngineLine {
  key: string;
  line_no: number;
  item_id: string;
  name: string | null;
  category_ids: string[];
  quantity: string;
  /* unit price including modifiers, before tax */
  unit_price: string;
  tax_rate: string | null;
}

export interface EngineCart {
  lines: EngineLine[];
  delivery_fee: string;
}

export interface CustomerInfo {
  id: string;
  segment_ids: string[];
  health_segment: string | null;
  vip_tier_id: string | null;
  vip_tier_code: string | null;
  is_first_order: boolean;
  lifetime_spend: string;
  lifetime_orders: number;
  birthday_in_days: number | null;
}

export interface VipPolicy {
  tier_id: string;
  tier_code: string | null;
  discount_type: 'percentage' | 'amount';
  discount_value: string;
  max_discount_amount: string | null;
  stackable: boolean;
}

export interface MarginPolicyDef {
  scope_type: 'tenant' | 'category' | 'item';
  scope_ref_id: string | null;
  min_margin_percent: string;
  breach_action: 'block' | 'warn' | 'require_approval';
}

export interface CatalogItem {
  name: string;
  base_price: string;
  category_ids: string[];
}

export interface CounterValue {
  used_count: number;
  used_amount: string;
}

export interface EngineSettings {
  stacking_mode: 'priority' | 'best_for_customer';
  vip_precedence: 'canon' | 'promotion_first';
  best_combo_cap: number;
  max_total_discount_percent: string | null;
  max_total_discount_amount: string | null;
  currency_scale: number;
}

export interface EngineContext {
  branch_id: string;
  branch_timezone: string;
  /* the order's own business date when known; else derived from now + tz */
  business_date: string | null;
  channel: string;
  order_type: string | null;
  now: Date;
  customer: CustomerInfo | null;
  /* coupons the service already validated: code -> promotion it unlocks */
  coupon_matches: { code: string; promotion_id: string }[];
  payment_method: string | null;
  catalog: Record<string, CatalogItem>;
  /* promotion id -> scope key -> counter */
  counters: Record<string, Record<string, CounterValue>>;
  vip: VipPolicy | null;
  manual_discount_total: string;
  margin_policies: MarginPolicyDef[];
  item_costs: Record<string, string>;
  margin_override_approved: boolean;
  settings: EngineSettings;
  /* preview / simulation switches */
  ignore_schedule: boolean;
  ignore_usage: boolean;
}

/* ------------------------------ output ----------------------------- */

export interface AppliedUnit {
  line_key: string;
  line_no: number;
  unit_index: number | null;
  discount: string;
  matched_role: 'buy' | 'get' | 'discount' | 'component';
  is_free_item: boolean;
}

export interface PointsGrant {
  promotion_id: string;
  kind: 'points_multiplier' | 'bonus_points';
  value: string;
}

export interface SuggestedLine {
  promotion_id: string;
  reason: string;
  item_id: string;
  quantity: number;
  unit_price: string;
}

export interface EngineHint {
  promotion_id: string;
  type: 'next_tier' | 'bundle_missing_item' | 'customer_choice';
  message: string;
  amount: string | null;
  item_id: string | null;
}

export interface TraceEntry {
  promotion_id: string;
  code: string;
  result: 'applied' | 'rejected';
  reason: string | null;
  blocked_by: string | null;
  detail: string | null;
}

export interface AppliedPromotion {
  promotion_id: string;
  version_no: number;
  code: string;
  name_ar: string;
  name_en: string | null;
  promo_type: PromoType | 'vip_auto';
  source: 'promotion' | 'vip_auto';
  priority: number;
  precedence_class: number;
  total_discount: string;
  delivery_fee_discount: string;
  free_item_value: string;
  capped_amount: string;
  applied_tier_no: number | null;
  coupon_code: string | null;
  lines: AppliedUnit[];
  margin_warning: boolean;
}

export interface LineAllocation {
  line_key: string;
  line_no: number;
  gross: string;
  discount: string;
  net: string;
  tax: string;
  by_promotion: { promotion_id: string; amount: string }[];
}

export interface VipDecision {
  tier_id: string;
  applies: boolean;
  suppress: boolean;
  discount_amount: string;
  reason: string | null;
}

export interface MarginBreach {
  promotion_id: string;
  item_id: string;
  expected_margin: string;
  min_margin_percent: string;
  breach_action: 'block' | 'warn' | 'require_approval';
}

export interface EvaluationTotals {
  subtotal_before_discount: string;
  total_promo_discount: string;
  delivery_fee_gross: string;
  delivery_fee_discount: string;
  total_before_tax: string;
  total_tax: string;
  grand_total: string;
  capped_amount: string;
}

export interface EvaluationResult {
  applied: AppliedPromotion[];
  vip: VipDecision | null;
  totals: EvaluationTotals;
  line_allocations: LineAllocation[];
  suggested_lines: SuggestedLine[];
  hints: EngineHint[];
  points: PointsGrant[];
  decision_trace: TraceEntry[];
  margin_breaches: MarginBreach[];
  stacking_strategy: 'priority' | 'best_for_customer';
}

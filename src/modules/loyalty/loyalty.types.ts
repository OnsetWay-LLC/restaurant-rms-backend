/*
 * LOY — shared row and result types.
 */

export const LOYALTY_APP = 'app';

export type PointTxType =
  | 'earn'
  | 'redeem'
  | 'expire'
  | 'cancel'
  | 'adjust'
  | 'bonus'
  | 'reversal'
  | 'restore';

export type AccountingMethod = 'deferred' | 'simple';

export type BalanceScope = 'unified' | 'per_branch';

/* the rules in force at a moment (loy_settings_history) */
export interface RuleSettings {
  id: string;
  effective_from: Date;
  earn_rate: string;
  points_per_unit: number;
  redeem_multiple: number;
  min_redeem_points: number;
  max_redeem_pct: string;
  expiry_months: number;
  reminder_days: number;
  daily_cross_branch_cap: number;
  manager_adjust_cap: number;
  commission_on_redeemed_items: boolean;
  staff_participation: boolean;
  same_day_alert_threshold: number;
  revalued_at: Date | null;
  reason: string | null;
  created_by: string | null;
  created_at: Date;
}

/* chosen once / not versioned (loy_settings) */
export interface CoreSettings {
  balance_scope: BalanceScope;
  accounting_method: AccountingMethod;
  locked_at: Date | null;
  gc_min_validity_months: number;
  gc_breakage_enabled: boolean;
  gc_cash_refund_threshold: string;
  updated_at: Date | null;
}

export type LoyaltySettings = RuleSettings & CoreSettings;

export interface TxRow {
  id: string;
  customer_id: string;
  branch_id: string;
  device_id: string | null;
  tx_type: PointTxType;
  points: number;
  value_amount: string;
  balance_after: number;
  order_id: string | null;
  invoice_id: string | null;
  refund_id: string | null;
  payment_id: string | null;
  lot_id: string | null;
  reverses_tx_id: string | null;
  idempotency_key: string;
  journal_entry_id: string | null;
  reason: string | null;
  meta: unknown;
  created_by: string | null;
  created_at: Date;
}

export interface LotRow {
  id: string;
  customer_id: string;
  branch_id: string;
  earn_tx_id: string;
  source: 'earn' | 'bonus' | 'adjust';
  earned_at: Date;
  expires_at: Date;
  original_expires_at: Date;
  points_original: number;
  points_remaining: number;
  unit_value: string;
  expired_at: Date | null;
  extended_count: number;
  created_at: Date;
}

export interface CustomerLite {
  id: string;
  name: string;
  phone: string;
  anonymized_at: Date | null;
  merged_into: string | null;
  is_blacklisted: boolean;
  loyalty_enrolled: boolean;
}

/* money split by the branch whose books hold the liability */
export interface AmountPart {
  branch_id: string;
  amount: string;
}

export interface LotPart {
  lot_id: string;
  branch_id: string;
  points: number;
  amount: string;
}

export interface EffectiveTier {
  tier_id: string;
  tier_code: string;
  name: string;
  priority: number;
  earn_multiplier: string;
  source: 'auto' | 'grant';
  valid_until: Date | null;
}

/*
 * W4_TRF_WHS — types of the approval rules, escalation, pricing,
 * Due-To / Due-From, recurring transfers and reorder suggestions.
 */

export const VARIANCE_BEARERS = ['source', 'destination', 'split'] as const;
export type VarianceBearer = (typeof VARIANCE_BEARERS)[number];

export interface TrfSettings {
  id: number;
  require_parent_approval: boolean;
  parent_approval_role_codes: string[];
  escalation_enabled: boolean;
  approval_remind_after_hours: number;
  approval_escalate_after_hours: number;
  variance_escalate_after_hours: number;
  variance_escalate_2_after_hours: number;
  variance_bearer: VarianceBearer;
  recurring_enabled: boolean;
  suggestions_enabled: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export const PRICING_METHODS = ['actual_cost', 'markup_percent'] as const;
export type PricingMethod = (typeof PRICING_METHODS)[number];

export interface PricingPolicy {
  id: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  pricing_method: PricingMethod;
  markup_percent: string;
  updated_at: Date;
  updated_by: string | null;
}

export interface EffectivePricing {
  pricing_method: PricingMethod;
  markup_percent: string;
  /* tenant | branch_pair | default */
  scope: 'tenant' | 'branch_pair' | 'default';
}

export interface IntercompanyEntry {
  id: string;
  transfer_id: string;
  transfer_number: string;
  voucher_id: string;
  voucher_number: string;
  due_from_branch_id: string;
  due_from_branch_name: string | null;
  due_to_branch_id: string;
  due_to_branch_name: string | null;
  pricing_method: PricingMethod;
  markup_percent: string;
  cost_value: string;
  transfer_value: string;
  /* returned goods (RTV) at the issue price */
  returned_value: string;
  /* written-off goods (WOF) at cost */
  written_off_cost: string;
  /* part of the write-off the destination does not pay (FR-TRF-019) */
  written_off_borne_by_source: string;
  /* what the destination still owes the source */
  net_due: string;
  status: 'open' | 'settled';
  created_at: Date;
  settled_at: Date | null;
  settle_note: string | null;
}

export interface IntercompanyBalanceRow {
  due_from_branch_id: string;
  due_from_branch_name: string | null;
  due_to_branch_id: string;
  due_to_branch_name: string | null;
  open_entries: number;
  net_due: string;
}

export interface IntercompanyReport {
  items: IntercompanyEntry[];
  balances: IntercompanyBalanceRow[];
}

export interface PendingVarianceRow {
  kind: 'variance' | 'approval';
  transfer_id: string;
  transfer_number: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  status: string;
  pending_since: Date;
  age_hours: number;
  /* qty rejected at receipt and waiting for RTV / WOF (variance only) */
  pending_qty: string | null;
  escalation_level: number;
  /* true once the second (general manager) level was reached */
  is_critical: boolean;
}

export interface EscalationRunResult {
  approvals_reminded: number;
  approvals_escalated: number;
  variances_escalated: number;
  resolved: number;
}

export const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export interface RecurringTransfer {
  id: string;
  name: string;
  template_id: string;
  template_name: string | null;
  frequency: RecurringFrequency;
  weekday: number | null;
  day_of_month: number | null;
  next_run_on: string;
  end_on: string | null;
  auto_submit: boolean;
  is_active: boolean;
  last_run_at: Date | null;
  last_transfer_id: string | null;
  last_error: string | null;
  created_at: Date;
}

export interface RecurringRunResult {
  recurring_id: string;
  transfer_id: string | null;
  transfer_number: string | null;
  submitted: boolean;
  error: string | null;
}

export type SuggestionStatus = 'open' | 'converted' | 'dismissed' | 'expired';

export interface TransferSuggestion {
  id: string;
  alert_id: string;
  item_id: string;
  item_sku: string | null;
  item_name: string | null;
  source_warehouse_id: string;
  source_warehouse_name: string | null;
  destination_warehouse_id: string;
  destination_warehouse_name: string | null;
  suggested_qty: string;
  source_available_qty: string;
  status: SuggestionStatus;
  transfer_id: string | null;
  created_at: Date;
}

export interface SuggestionGenerateResult {
  created: number;
  expired: number;
}

export interface SuggestionConvertResult {
  transfers: { id: string; transfer_number: string; lines: number }[];
}

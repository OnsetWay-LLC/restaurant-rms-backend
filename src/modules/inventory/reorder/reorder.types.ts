export const ALERT_STATUSES = ['open', 'resolved'] as const;
export type ReorderAlertStatus = (typeof ALERT_STATUSES)[number];

/*
 * Why an alert was closed.
 */
export type ResolvedReason =
  'stock_replenished' | 'policy_removed' | 'policy_changed';

/*
 * Shortage band for the UI badge.
 * critical: nothing left · high: ≤ half of the level · normal: the rest.
 */
export type ReorderSeverity = 'critical' | 'high' | 'normal';

export interface ReorderAlert {
  id: string;
  item_id: string;
  branch_id: string | null;
  current_qty: string;
  reorder_level: string;
  status: ReorderAlertStatus;
  triggered_at: Date;
  updated_at: Date | null;
  resolved_at: Date | null;
  resolved_reason: ResolvedReason | null;
}

export interface ReorderAlertRow extends ReorderAlert {
  item_sku: string;
  item_name: string;
  base_uom_id: string;
  reorder_qty: string | null;
  reorder_uom_id: string | null;
  branch_name: string | null;
}

export interface ReorderAlertView extends ReorderAlertRow {
  shortage_qty: string;
  severity: ReorderSeverity;
}

export interface ReorderItemRow {
  id: string;
  sku: string;
  name: string;
  status: string;
  base_uom_id: string;
  reorder_level: string | null;
  reorder_qty: string | null;
  reorder_uom_id: string | null;
  reorder_level_base: string | null;
}

export interface BranchBalanceRow {
  branch_id: string | null;
  qty: string;
}

export interface ReorderBranchStatus {
  branch_id: string | null;
  branch_name: string | null;
  qty_on_hand: string;
  below_level: boolean;
  open_alert_id: string | null;
}

export interface ReorderPolicyView {
  item_id: string;
  sku: string;
  name: string;
  base_uom_id: string;
  reorder_level: string | null;
  reorder_qty: string | null;
  reorder_uom_id: string | null;
  reorder_level_base: string | null;
  branches: ReorderBranchStatus[];
}

export interface ReorderAlertListFilters {
  status: ReorderAlertStatus;
  branch_id?: string;
  item_id?: string;
  limit: number;
  offset: number;
}

export interface ReorderAlertListResult {
  items: ReorderAlertView[];
  total: number;
  page: number;
  limit: number;
}

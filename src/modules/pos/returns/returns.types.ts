export const RETURN_DISPOSITIONS = ['restock', 'waste', 'none'] as const;

export type ReturnDisposition = (typeof RETURN_DISPOSITIONS)[number];

export type ReturnMode = 'lines' | 'amount';

export interface ReturnSettingsRow {
  branch_id: string;
  auto_restock: boolean;
  default_disposition: ReturnDisposition;
  waste_reason_codes: string[];
  none_reason_codes: string[];
  block_cash_over_drawer: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface ReturnSettingsView extends ReturnSettingsRow {
  is_default: boolean;
}

/* what the caller asked for; stored in ret_refund_effects.request so a retry repeats it */
export interface ReturnRequestInput {
  mode: ReturnMode;
  line_dispositions: Record<string, ReturnDisposition>;
  default_disposition: ReturnDisposition | null;
}

/* the part of CreateRefundDto the automation reads */
export interface ReturnDtoLike {
  lines?: { line_id: string; disposition?: ReturnDisposition }[];
  default_disposition?: ReturnDisposition;
}

export type StockStatus = 'processing' | 'done' | 'partial' | 'none' | 'failed';

export interface RefundEffectsRow {
  refund_id: string;
  order_id: string;
  branch_id: string;
  mode: ReturnMode;
  stock_status: StockStatus;
  stock_error: string | null;
  request: ReturnRequestInput | null;
  restocked_cost: string;
  waste_cost: string;
  cash_session_id: string | null;
  drawer_cash_out: string;
  drawer_expected_after: string | null;
  drawer_shortfall: boolean;
  attempts: number;
  processed_at: Date | null;
  created_at: Date;
}

export interface RefundLineEffectRow {
  refund_id: string;
  order_line_id: string;
  item_id: string;
  item_name: string;
  quantity: string;
  disposition: ReturnDisposition;
  disposition_source: string;
  stock_cost: string;
  note: string | null;
}

export interface StockReturnRow {
  id: string;
  refund_id: string;
  order_line_id: string;
  link_id: string;
  inventory_item_id: string;
  warehouse_id: string;
  qty: string;
  mode: 'reversal' | 'adjustment';
  source_movement_id: string;
  movement_id: string | null;
  cost: string;
  created_at: Date;
}

export interface RefundEffectsView {
  effects: RefundEffectsRow | null;
  lines: RefundLineEffectRow[];
  stock_returns: StockReturnRow[];
}

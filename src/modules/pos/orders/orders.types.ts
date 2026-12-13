import type { MappingKey } from '../../accounting/accounting.constants';

export const ORDER_TYPES = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

export type OrderType = (typeof ORDER_TYPES)[number];

/* every status an order can have (ck_pos_orders_status) */
export const ORDER_STATUSES = [
  'draft',
  'confirmed',
  'in_kitchen',
  'ready',
  'served',
  'paid',
  'closed',
  'parked',
  'voided',
  'refunded',
  'cancelled',
  'merged',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/* statuses in which lines can still be added or changed */
export const EDITABLE_STATUSES: string[] = [
  'draft',
  'confirmed',
  'in_kitchen',
  'ready',
  'served',
];

/* statuses in which the order can take a payment (A7) */
export const PAYABLE_STATUSES: string[] = [...EDITABLE_STATUSES];

/* statuses that keep a table busy */
export const ACTIVE_STATUSES = [...EDITABLE_STATUSES, 'parked'];

export const LOCK_SECONDS = 30;

export interface OrderRow {
  id: string;
  branch_id: string;
  terminal_id: string;
  shift_id: string;
  cash_session_id: string;
  business_date: string;
  order_type: string;
  status: string;
  daily_no: number;
  table_id: string | null;
  guests: number | null;
  customer_id: string | null;
  opened_by: string;
  responsible_user_id: string;
  currency_code: string;
  notes: string | null;
  client_generated_id: string | null;
  locked_by: string | null;
  lock_expires_at: Date | null;
  version: number;
  cancel_reason: string | null;
  closed_at: Date | null;
  payable_total: string | null;
  paid_at: Date | null;
  invoice_id: string | null;
  refunded_total: string;
  parent_order_id: string | null;
  split_label: string | null;
  merged_into_order_id: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface OrderLineRow {
  id: string;
  order_id: string;
  line_no: number;
  item_id: string;
  name: string;
  names: unknown;
  sku: string | null;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  /* E3: the build-your-order picks (snapshot) and what they add to one unit */
  builder: unknown;
  builder_extra: string;
  /* E8: a meal is a group of lines sharing combo_line_id; the first carries the price and the snapshot */
  combo_id: string | null;
  combo_line_id: string | null;
  combo_snapshot: unknown;
  price_source: string | null;
  tax_group_code: string | null;
  discount_amount: string;
  status: string;
  kitchen_status: string;
  course: number;
  notes: string | null;
  sent_at: Date | null;
  station_id: string | null;
  send_batch: number | null;
  ready_at: Date | null;
  served_at: Date | null;
  void_reason_code: string | null;
  void_approved_by: string | null;
  voided_from_line_id: string | null;
  created_by: string;
  removed_by: string | null;
  removed_at: Date | null;
  remove_reason: string | null;
  created_at: Date;
}

export interface OrderLineModifierRow {
  id: string;
  line_id: string;
  group_id: string;
  option_id: string;
  group_name: string;
  name: string;
  names: unknown;
  price_delta: string;
}

export interface SectionRow {
  id: string;
  branch_id: string;
  name: string;
  sort_order: number;
  is_active: boolean;
}

export interface TableRow {
  id: string;
  branch_id: string;
  section_id: string;
  code: string;
  seats: number;
  status: string;
  is_active: boolean;
  merged_into: string | null;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  seq: number;
  event_type: string;
  line_id: string | null;
  payload: unknown;
  reason: string | null;
  actor_user_id: string;
  prev_hash: string | null;
  hash: string;
  created_at: Date;
}

export interface OrderDiscountRow {
  id: string;
  order_id: string;
  line_id: string | null;
  source: string;
  kind: string;
  value: string;
  amount: string;
  reason_code: string | null;
  reason: string | null;
  requested_by: string;
  approved_by: string | null;
  status: string;
  created_at: Date;
  removed_by: string | null;
  removed_at: Date | null;
  reward_redemption_id?: string | null;
}

export interface PaymentSettlement {
  settlement_key: MappingKey;
  parts: { branch_id: string; amount: string }[];
  points?: number;
  card_id?: string;
  masked_number?: string;
}

export interface PaymentRow {
  id: string;
  order_id: string;
  branch_id: string;
  terminal_id: string;
  shift_id: string;
  cash_session_id: string;
  method: string;
  amount: string;
  tendered: string | null;
  change_given: string;
  tip_amount: string;
  tip_user_id: string | null;
  currency_code: string;
  reference: string | null;
  customer_id: string | null;
  wallet_funding: { branch_id: string; amount: string }[] | null;
  /* LOY tender (loyalty_points / gift_card): parts per branch + settlement key */
  settlement: PaymentSettlement | null;
  restored_amount: string;
  status: string;
  client_generated_id: string | null;
  created_by: string;
  created_at: Date;
}

export interface InvoiceRow {
  id: string;
  order_id: string;
  branch_id: string;
  invoice_year: number;
  invoice_seq: number;
  invoice_no: string;
  business_date: string;
  issued_at: Date;
  issued_by: string;
  currency_code: string;
  customer_id: string | null;
  subtotal: string;
  discount_total: string;
  service_charge: string;
  sales_tax: string;
  tip_total: string;
  rounding_adjustment: string;
  grand_total: string;
  tax_calculation_log_id: string | null;
  snapshot: unknown;
  journal_entry_id: string | null;
  status: string;
}

export interface ChequeRow {
  id: string;
  payment_id: string;
  order_id: string;
  branch_id: string;
  cheque_no: string;
  bank_name: string;
  drawer_name: string | null;
  due_date: string;
  amount: string;
  currency_code: string;
  customer_id: string | null;
  status: string;
  replaced_by_cheque_no: string | null;
  received_by: string;
  received_at: Date;
  status_changed_by: string | null;
  status_changed_at: Date | null;
}

export interface CreditLimitRow {
  customer_id: string;
  credit_limit: string;
  is_active: boolean;
  updated_by: string;
  updated_at: Date;
}

export interface RefundRow {
  id: string;
  refund_no: string;
  order_id: string;
  invoice_id: string;
  branch_id: string;
  terminal_id: string;
  shift_id: string;
  cash_session_id: string;
  business_date: string;
  method: string;
  amount: string;
  net_amount: string;
  tax_amount: string;
  service_charge_amount: string;
  currency_code: string;
  customer_id: string | null;
  reason_code: string;
  reason: string | null;
  reference: string | null;
  status: string;
  approved_by: string | null;
  journal_entry_id: string | null;
  client_generated_id: string | null;
  created_by: string;
  created_at: Date;
}

export const KIOSK_STATUSES = [
  'awaiting_payment',
  'confirmed',
  'payment_declined',
  'cancelled',
] as const;

export type KioskStatus = (typeof KIOSK_STATUSES)[number];

export const KIOSK_ORDER_TYPES = ['dine_in', 'takeaway'] as const;

export type KioskOrderType = (typeof KIOSK_ORDER_TYPES)[number];

/* a declined card may be tried again this many times in total */
export const MAX_CARD_ATTEMPTS = 3;

/* a card sale the customer never finished is cancelled after this long */
export const CARD_TIMEOUT_MINUTES = 5;

/* X1_REMAINING: after a card order is cancelled the terminal is still asked this long whether it approved in the meantime */
export const LATE_CHECK_MINUTES = 15;

/* X1_REMAINING: an automatic refund is tried this many times, then it is left to the manager */
export const MAX_REFUND_ATTEMPTS = 5;

/* an order waiting at the cashier is cancelled after this long */
export const COUNTER_TIMEOUT_MINUTES = 30;

/* the provider is asked at most once per this many ms while the kiosk polls every second */
export const CARD_POLL_GAP_MS = 1500;

export interface KioskOrderRow {
  id: string;
  branch_id: string;
  terminal_id: string;
  pos_order_id: string | null;
  pos_terminal_id: string | null;
  pos_user_id: string | null;
  daily_no: number | null;
  order_type: string;
  customer_name: string | null;
  payment_method: string;
  status: string;
  amount: string | null;
  currency_code: string | null;
  card_provider: string | null;
  card_ref: string | null;
  card_txn_ref: string | null;
  card_auth_code: string | null;
  card_brand: string | null;
  card_last4: string | null;
  card_checked_at: Date | null;
  card_attempts: number;
  attempt_started_at: Date;
  decline_reason: string | null;
  cancel_reason: string | null;
  lines: unknown;
  idempotency_key: string | null;
  paid_at: Date | null;
  kitchen_sent_at: Date | null;
  payment_recorded_at: Date | null;
  pos_error: string | null;
  pos_attempts: number;
  /* X1_REMAINING: card approved after the order was cancelled */
  refund_status: string | null;
  refund_ref: string | null;
  refund_note: string | null;
  refund_attempts: number;
  late_approval_at: Date | null;
  late_check_until: Date | null;
  refund_updated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

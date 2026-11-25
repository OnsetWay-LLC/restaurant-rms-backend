import type { MappingKey } from '../accounting/accounting.constants';

export const APP = 'app';

export const CUSTOMER_TYPES = ['individual', 'company'] as const;
export const CUSTOMER_STATUSES = [
  'active',
  'inactive',
  'on_hold',
  'blacklisted',
] as const;

export const PAYMENT_METHODS = [
  'cash',
  'card',
  'wallet',
  'bank_transfer',
  'cheque',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const RESET_FREQUENCIES = ['never', 'monthly', 'yearly'] as const;
export type ResetFrequency = (typeof RESET_FREQUENCIES)[number];

/* the account the voucher type posts against, opposite the cash / bank side */
export const COUNTER_KEYS = [
  'accounts_receivable',
  'customer_deposits',
  'discount_promotions',
] as const;
export type CounterKey = (typeof COUNTER_KEYS)[number];

/* revenue accounts a corporate invoice can post to */
export const REVENUE_KEYS = [
  'sales_food_dine_in',
  'sales_food_takeaway',
  'sales_food_delivery',
  'sales_beverage_dine_in',
  'sales_beverage_takeaway_delivery',
] as const;
export type RevenueKey = (typeof REVENUE_KEYS)[number];

/* where the money lands (receipt) or leaves (payment), by method */
export const TENDER_KEY: Record<PaymentMethod, MappingKey> = {
  cash: 'cash_main',
  card: 'card_clearing',
  wallet: 'wallet_clearing',
  bank_transfer: 'cash_main',
  cheque: 'cheques_under_collection',
};

export const PAYOUT_KEY: Record<PaymentMethod, MappingKey> = {
  cash: 'cash_main',
  card: 'card_clearing',
  wallet: 'wallet_clearing',
  bank_transfer: 'cash_main',
  cheque: 'cash_main',
};

export const INVOICE_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'posted',
  'reversed',
  'cancelled',
] as const;

export const COLLECTION_STATUSES = [
  'not_due',
  'due_soon',
  'overdue',
  'in_collection',
  'written_off',
  'paid',
] as const;

export const ACTIVITY_TYPES = ['call', 'visit', 'promise_to_pay'] as const;

export const DOC_TYPES = ['quote', 'order', 'delivery_note'] as const;
export type DocType = (typeof DOC_TYPES)[number];

export const TAX_CHANNEL_VALUES = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

export const BILLING_SCHEDULES = [
  'one_time',
  'milestone',
  'monthly_recurring',
] as const;

export const CHEQUE_ACTIONS = [
  'schedule-deposit',
  'deposit',
  'clear',
  'bounce',
  'replace',
  'write-off',
] as const;
export type ChequeAction = (typeof CHEQUE_ACTIONS)[number];

export const MAX_STATEMENT_MONTHS = 24;
export const MAX_DOC_LINES = 500;
export const WRITE_OFF_MIN_REASON = 20;
export const MAX_PAGE_SIZE = 200;

/* number series (the counter table keys) */
export const SERIES = {
  customer: { code: 'CUS', prefix: 'CUS', frequency: 'never' },
  invoice: { code: 'INV', prefix: 'INV', frequency: 'yearly' },
  credit_note: { code: 'CN', prefix: 'CN', frequency: 'yearly' },
  quote: { code: 'QT', prefix: 'QT', frequency: 'yearly' },
  order: { code: 'SO', prefix: 'SO', frequency: 'yearly' },
  delivery_note: { code: 'DN', prefix: 'DN', frequency: 'yearly' },
  contract: { code: 'CTR', prefix: 'SC', frequency: 'never' },
} as const;

/* permission codes used inside services (the controllers use the literals) */
export const PERM = {
  creditOverride: 'sal.credit_hold.override',
  receiptVoidApprove: 'sal.receipt_voucher.void_approve',
  paymentVoidApprove: 'sal.payment_voucher.void_approve',
  invoiceVoidApprove: 'sal.invoice.void_approve',
  paymentApprove: 'sal.payment_voucher.approve',
  creditNoteApprove: 'sal.credit_note.approve',
  chequeManage: 'sal.cheque.manage',
} as const;

export const DOCUMENT_TYPES = ['quote', 'order', 'delivery_note'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

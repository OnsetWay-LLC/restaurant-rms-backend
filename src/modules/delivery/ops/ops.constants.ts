export const SOURCES = [
  'pos',
  'call_center',
  'mobile_app',
  'kiosk',
  'website',
] as const;

export const PAYMENT_MODES = [
  'cod_cash',
  'prepaid',
  'card_on_delivery',
] as const;

export const FAIL_REASONS = [
  'customer_unreachable',
  'wrong_address',
  'customer_refused',
  'payment_refused',
  'order_damaged',
  'driver_accident',
  'security_denied_entry',
  'other',
] as const;

export const DECISIONS = ['retry', 'return_to_store', 'cancel'] as const;

export const REJECT_REASONS = [
  'item_unavailable',
  'kitchen_overloaded',
  'branch_closing',
  'address_out_of_range',
  'duplicate_order',
  'other',
] as const;

export const CANCEL_PARTIES = ['provider', 'restaurant', 'customer'] as const;

export const RESOLUTIONS = [
  'accept_platform',
  'write_off',
  'corrected',
  'dismiss',
] as const;

export const CLASSIFICATIONS = [
  'bank_transfer_fee',
  'platform_fee',
  'bonus',
  'refund_chargeback',
  'rounding',
  'other',
] as const;

/* allowed moves of a delivery order (FR-DLV-005) */
export const TRANSITIONS: Record<string, string[]> = {
  new: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'ready_for_dispatch', 'cancelled'],
  preparing: ['ready_for_dispatch', 'cancelled'],
  ready_for_dispatch: ['assigned', 'cancelled'],
  assigned: [
    'picked_up',
    'out_for_delivery',
    'ready_for_dispatch',
    'cancelled',
  ],
  picked_up: ['out_for_delivery', 'failed_delivery'],
  out_for_delivery: ['delivered', 'failed_delivery'],
  failed_delivery: ['ready_for_dispatch', 'returned', 'cancelled'],
  delivered: [],
  returned: [],
  cancelled: [],
};

export const TERMINAL = ['delivered', 'returned', 'cancelled'];
export const ACTIVE_DRIVER_STATES = [
  'assigned',
  'picked_up',
  'out_for_delivery',
];
export const OPEN_STATES = [
  'new',
  'confirmed',
  'preparing',
  'ready_for_dispatch',
  'assigned',
  'picked_up',
  'out_for_delivery',
  'failed_delivery',
];

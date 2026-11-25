import type { QrSettingsRow } from '../qr.types';

export type CardSaleState = 'pending' | 'approved' | 'declined' | 'cancelled';

export interface CardSaleRequest {
  /* our reference of the sale (the kiosk order id) */
  reference: string;
  /* 4-decimal string in the order currency */
  amount: string;
  currency: string;
  /* the id of the card reader at this kiosk (pos_terminals.card_device_ref) */
  deviceRef: string | null;
  branchId: string;
  attempt: number;
}

/* X1_REMAINING: a refund / void of a sale the terminal approved after the order was cancelled */
export interface CardRefundRequest {
  /* the provider's id of the sale */
  ref: string;
  /* our reference of the sale (the kiosk order id) */
  reference: string;
  amount: string;
  currency: string;
  txn_ref: string | null;
}

export interface CardRefundResult {
  /* refunded = the provider confirmed; manual = this provider cannot refund by API (do it at the terminal); failed = it tried and failed (retry) */
  state: 'refunded' | 'manual' | 'failed';
  ref: string | null;
  reason: string | null;
}

export interface CardSaleResult {
  state: CardSaleState;
  /* the provider's id of this sale; pass it back to status() / cancel() */
  ref: string;
  txn_ref: string | null;
  auth_code: string | null;
  reason: string | null;
}

/*
 * The card terminal at the kiosk. The backend sends the amount; the terminal
 * (the provider) talks to the customer's card and answers. The backend never
 * sees a card number. Implementations: disabled (default), mock (tests),
 * connector (any HTTP API through the N1 connectors framework).
 */
export interface KioskCardProvider {
  readonly code: string;
  isAvailable(settings: QrSettingsRow): Promise<boolean>;
  start(
    settings: QrSettingsRow,
    request: CardSaleRequest,
  ): Promise<CardSaleResult>;
  status(
    settings: QrSettingsRow,
    ref: string,
    reference: string,
  ): Promise<CardSaleResult>;
  cancel(
    settings: QrSettingsRow,
    ref: string,
    reference: string,
  ): Promise<void>;
  /* X1_REMAINING: void / refund an approved sale (never throws for an unreachable provider: answers failed) */
  refund(
    settings: QrSettingsRow,
    request: CardRefundRequest,
  ): Promise<CardRefundResult>;
}

/* the provider could not be reached / refused to start: the kiosk shows "payment unavailable" */
export class CardProviderUnavailableError extends Error {}

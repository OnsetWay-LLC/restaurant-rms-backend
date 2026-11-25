import type {
  CaptureMethod,
  IntentStatus,
  ProviderMode,
} from '../payments.constants';

/* what a provider adapter needs at call time (secrets already decrypted, never logged) */
export interface ProviderRuntimeConfig {
  id: string;
  provider_code: string;
  mode: ProviderMode;
  secret_key: string | null;
  publishable_key: string | null;
  webhook_secret: string | null;
  default_currency: string | null;
  capture_method: CaptureMethod;
  settings: Record<string, unknown>;
}

export interface ProviderIntentInput {
  /* decimal string, e.g. "12.500" */
  amount: string;
  currency: string;
  capture_method: CaptureMethod;
  description: string | null;
  metadata: Record<string, string>;
  /* provider token of the customer's payment method (never a card number) */
  payment_method: string | null;
  confirm: boolean;
  return_url: string | null;
  idempotency_key: string;
}

/* the normalised view of a provider payment, the same for every provider */
export interface ProviderIntentState {
  provider_intent_id: string;
  status: IntentStatus;
  /* decimal strings with 4 decimals */
  amount: string | null;
  amount_captured: string | null;
  amount_capturable: string | null;
  currency: string | null;
  client_secret: string | null;
  next_action_url: string | null;
  card_brand: string | null;
  card_last4: string | null;
  auth_code: string | null;
  receipt_url: string | null;
  fee_amount: string | null;
  error_code: string | null;
  error_message: string | null;
}

export interface ProviderRefundInput {
  provider_intent_id: string;
  amount: string;
  currency: string;
  reason: string | null;
  idempotency_key: string;
  metadata: Record<string, string>;
}

export interface ProviderRefundState {
  provider_refund_id: string;
  provider_intent_id: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  amount: string | null;
  currency: string | null;
  failure_code: string | null;
}

export interface ProviderDisputeState {
  provider_dispute_id: string;
  provider_intent_id: string | null;
  amount: string;
  currency: string;
  reason: string | null;
  status: string;
  outcome: 'won' | 'lost' | null;
  evidence_due_by: Date | null;
}

export interface ProviderWebhookEvent {
  id: string;
  type: string;
  kind: 'intent' | 'refund' | 'dispute' | 'other';
  intent?: ProviderIntentState;
  refund?: ProviderRefundState;
  dispute?: ProviderDisputeState;
}

export interface ProviderSettlementLine {
  txn_id: string;
  /* payment intent id for a charge, refund id for a refund */
  ref: string | null;
  kind: 'charge' | 'refund' | 'fee' | 'payout' | 'dispute' | 'other';
  gross: string;
  fee: string;
  net: string;
  currency: string;
  occurred_at: Date | null;
}

export interface ProviderTestResult {
  ok: boolean;
  message: string;
}

/* adapter failure: network down, invalid key, provider 5xx ... */
export class PaymentProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/*
 * FR-PAY-001: one interface for every payment provider (Stripe now; Geidea /
 * HyperPay / Network ... later). An adapter never touches the database; the
 * intents service owns all state. No adapter works until its config is
 * enabled AND has keys.
 */
export interface PaymentProvider {
  readonly code: string;
  /* shown in the admin UI */
  readonly label: string;
  /* credential fields the owner must supply (for the frontend form) */
  readonly credentialFields: string[];

  createIntent(
    cfg: ProviderRuntimeConfig,
    input: ProviderIntentInput,
  ): Promise<ProviderIntentState>;
  retrieveIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
  ): Promise<ProviderIntentState>;
  confirmIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    paymentMethod: string | null,
    returnUrl: string | null,
  ): Promise<ProviderIntentState>;
  captureIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    amount: string | null,
    currency: string,
    idempotencyKey: string,
  ): Promise<ProviderIntentState>;
  cancelIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    idempotencyKey: string,
  ): Promise<ProviderIntentState>;
  refund(
    cfg: ProviderRuntimeConfig,
    input: ProviderRefundInput,
  ): Promise<ProviderRefundState>;
  /* verifies the signature of a raw webhook body, throws PaymentProviderError on a bad one */
  parseWebhook(
    cfg: ProviderRuntimeConfig,
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): ProviderWebhookEvent;
  listSettlementLines(
    cfg: ProviderRuntimeConfig,
    from: Date,
    to: Date,
  ): Promise<ProviderSettlementLine[]>;
  testConnection(cfg: ProviderRuntimeConfig): Promise<ProviderTestResult>;
}

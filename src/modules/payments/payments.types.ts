import type {
  CaptureMethod,
  IntentStatus,
  ProviderMode,
  SourceType,
} from './payments.constants';

export interface ProviderConfigRow {
  id: string;
  provider_code: string;
  branch_id: string | null;
  display_name: string;
  enabled: boolean;
  mode: ProviderMode;
  publishable_key: string | null;
  credentials_enc: string | null;
  webhook_secret_enc: string | null;
  default_currency: string | null;
  capture_method: CaptureMethod;
  settings: Record<string, unknown>;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface IntentRow {
  id: string;
  config_id: string;
  provider_code: string;
  branch_id: string | null;
  source_type: SourceType;
  source_id: string | null;
  terminal_id: string | null;
  customer_id: string | null;
  amount: string;
  currency: string;
  capture_method: CaptureMethod;
  status: IntentStatus;
  provider_intent_id: string | null;
  idempotency_key: string;
  amount_captured: string;
  amount_refunded: string;
  fee_amount: string | null;
  fee_estimated: boolean;
  card_brand: string | null;
  card_last4: string | null;
  auth_code: string | null;
  receipt_url: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  pos_payment_id: string | null;
  description: string | null;
  metadata: Record<string, string>;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
  authorized_at: Date | null;
  captured_at: Date | null;
  canceled_at: Date | null;
}

export interface RefundRow {
  id: string;
  intent_id: string;
  provider_refund_id: string | null;
  amount: string;
  currency: string;
  reason: string | null;
  note: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  failure_code: string | null;
  idempotency_key: string;
  pos_refund_id: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

/* the public view of an intent: never contains provider secrets */
export interface IntentView extends Omit<IntentRow, 'idempotency_key'> {
  /* only on create / confirm / refresh, never stored */
  client_secret: string | null;
  next_action_url: string | null;
  idempotent_replay: boolean;
}

export interface DisputeRow {
  id: string;
  intent_id: string | null;
  provider_code: string;
  provider_dispute_id: string;
  provider_intent_id: string | null;
  amount: string;
  currency: string;
  reason: string | null;
  status: string;
  outcome: 'won' | 'lost' | null;
  evidence_due_by: Date | null;
  note: string | null;
  created_at: Date;
  updated_at: Date | null;
  closed_at: Date | null;
  updated_by: string | null;
}

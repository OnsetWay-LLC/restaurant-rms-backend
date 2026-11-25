export const APP = 'app';

/* injection tokens */
export const PAY_HTTP_CLIENT = Symbol('PAY_HTTP_CLIENT');
export const PAY_PROVIDERS = Symbol('PAY_PROVIDERS');

export const INTENT_STATUSES = [
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'processing',
  'authorized',
  'succeeded',
  'canceled',
  'failed',
] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

export const CAPTURE_METHODS = ['automatic', 'manual'] as const;
export type CaptureMethod = (typeof CAPTURE_METHODS)[number];

export const SOURCE_TYPES = ['pos_order', 'drc_order', 'manual'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const PROVIDER_MODES = ['test', 'live'] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

export const REFUND_REASONS = [
  'requested_by_customer',
  'duplicate',
  'fraudulent',
] as const;

/* statuses of an intent that no longer change by themselves */
export const FINAL_STATUSES: IntentStatus[] = ['succeeded', 'canceled'];

/* a payment may differ from the bill by this much (same margin as POS) */
export const MATCH_MARGIN = '0.010';

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import { createHmac, timingSafeEqual } from 'node:crypto';

import type { IntentStatus } from '../payments.constants';
import { asRecord, fromMinor, num, str } from '../common/pay-util';

import type {
  ProviderDisputeState,
  ProviderIntentState,
  ProviderRefundState,
  ProviderSettlementLine,
  ProviderWebhookEvent,
} from './payment-provider';

/* pure helpers that turn Stripe JSON into the provider-neutral shapes */

const STRIPE_STATUS: Record<string, IntentStatus> = {
  requires_payment_method: 'requires_payment_method',
  requires_confirmation: 'requires_confirmation',
  requires_action: 'requires_action',
  processing: 'processing',
  requires_capture: 'authorized',
  succeeded: 'succeeded',
  canceled: 'canceled',
};

function minorToAmount(value: unknown, currency: string | null): string | null {
  const n = num(value);

  return n === null || !currency ? null : fromMinor(n, currency);
}

export function mapStripeIntent(
  raw: Record<string, unknown>,
): ProviderIntentState {
  const currency = str(raw.currency)?.toUpperCase() ?? null;
  const lastError = asRecord(raw.last_payment_error);
  const charge = asRecord(raw.latest_charge);
  const details = asRecord(charge?.payment_method_details);
  const card = asRecord(details?.card);
  const balance = asRecord(charge?.balance_transaction);
  const nextAction = asRecord(raw.next_action);
  const redirect = asRecord(nextAction?.redirect_to_url);
  const status = STRIPE_STATUS[str(raw.status) ?? ''] ?? 'processing';

  return {
    provider_intent_id: str(raw.id) ?? '',
    status,
    amount: minorToAmount(raw.amount, currency),
    amount_captured: minorToAmount(raw.amount_received, currency),
    amount_capturable: minorToAmount(raw.amount_capturable, currency),
    currency,
    client_secret: str(raw.client_secret),
    next_action_url: str(redirect?.url),
    card_brand: str(card?.brand),
    card_last4: str(card?.last4),
    auth_code: str(card?.authorization_code),
    receipt_url: str(charge?.receipt_url),
    fee_amount: balance
      ? minorToAmount(
          balance.fee,
          str(balance.currency)?.toUpperCase() ?? currency,
        )
      : null,
    error_code: lastError
      ? (str(lastError.decline_code) ?? str(lastError.code))
      : null,
    error_message: lastError ? str(lastError.message) : null,
  };
}

export function mapStripeRefund(
  raw: Record<string, unknown>,
): ProviderRefundState {
  const currency = str(raw.currency)?.toUpperCase() ?? null;
  const status = str(raw.status);

  return {
    provider_refund_id: str(raw.id) ?? '',
    provider_intent_id: str(raw.payment_intent),
    status:
      status === 'succeeded' || status === 'failed' || status === 'canceled'
        ? status
        : 'pending',
    amount: minorToAmount(raw.amount, currency),
    currency,
    failure_code: str(raw.failure_reason),
  };
}

export function mapStripeDispute(
  raw: Record<string, unknown>,
): ProviderDisputeState {
  const currency = str(raw.currency)?.toUpperCase() ?? 'USD';
  const status = str(raw.status) ?? 'needs_response';
  const evidence = asRecord(raw.evidence_details);
  const due = num(evidence?.due_by);

  return {
    provider_dispute_id: str(raw.id) ?? '',
    provider_intent_id: str(raw.payment_intent),
    amount: minorToAmount(raw.amount, currency) ?? '0.0000',
    currency,
    reason: str(raw.reason),
    status,
    outcome: status === 'won' ? 'won' : status === 'lost' ? 'lost' : null,
    evidence_due_by: due === null ? null : new Date(due * 1000),
  };
}

export function mapStripeEvent(
  raw: Record<string, unknown>,
): ProviderWebhookEvent {
  const id = str(raw.id) ?? '';
  const type = str(raw.type) ?? 'unknown';
  const object = asRecord(asRecord(raw.data)?.object);

  if (!object) return { id, type, kind: 'other' };

  if (type.startsWith('payment_intent.')) {
    return { id, type, kind: 'intent', intent: mapStripeIntent(object) };
  }

  if (type.startsWith('charge.dispute.')) {
    return { id, type, kind: 'dispute', dispute: mapStripeDispute(object) };
  }

  if (
    type === 'refund.created' ||
    type === 'refund.updated' ||
    type === 'refund.failed'
  ) {
    return { id, type, kind: 'refund', refund: mapStripeRefund(object) };
  }

  return { id, type, kind: 'other' };
}

export function mapStripeBalanceTransaction(
  raw: Record<string, unknown>,
): ProviderSettlementLine | null {
  const txnId = str(raw.id);
  const currency = str(raw.currency)?.toUpperCase();

  if (!txnId || !currency) return null;

  const source = raw.source;
  const sourceObj = asRecord(source);
  const category = str(raw.reporting_category) ?? str(raw.type) ?? 'other';
  let kind: ProviderSettlementLine['kind'] = 'other';

  if (category === 'charge' || category === 'payment') kind = 'charge';
  else if (category === 'refund' || category === 'payment_refund')
    kind = 'refund';
  else if (category === 'payout') kind = 'payout';
  else if (
    category === 'fee' ||
    category === 'stripe_fee' ||
    category === 'application_fee'
  )
    kind = 'fee';
  else if (category.startsWith('dispute')) kind = 'dispute';

  let ref: string | null =
    typeof source === 'string' ? source : str(sourceObj?.id);

  if (kind === 'charge') {
    ref = str(sourceObj?.payment_intent) ?? ref;
  }

  const created = num(raw.created);

  return {
    txn_id: txnId,
    ref,
    kind,
    gross: minorToAmount(raw.amount, currency) ?? '0.0000',
    fee: minorToAmount(raw.fee, currency) ?? '0.0000',
    net: minorToAmount(raw.net, currency) ?? '0.0000',
    currency,
    occurred_at: created === null ? null : new Date(created * 1000),
  };
}

/*
 * Stripe-Signature: "t=1700000000,v1=hex[,v1=hex]". The signed text is
 * "<t>.<raw body>" with HMAC-SHA256 and the endpoint secret (whsec_...).
 * Replay window: 5 minutes.
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  nowMs: number,
  toleranceSeconds = 300,
): boolean {
  if (!header) return false;

  let timestamp = '';
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const index = part.indexOf('=');

    if (index < 0) continue;

    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();

    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }

  const t = Number(timestamp);

  if (!Number.isFinite(t) || signatures.length === 0) return false;
  if (Math.abs(nowMs / 1000 - t) > toleranceSeconds) return false;

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected);

  return signatures.some((sig) => {
    const given = Buffer.from(sig);

    return (
      given.length === expectedBuf.length && timingSafeEqual(given, expectedBuf)
    );
  });
}

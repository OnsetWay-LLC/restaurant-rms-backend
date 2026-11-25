import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { money4, randomToken } from '../common/pay-util';

import { PaymentProviderError } from './payment-provider';
import type {
  PaymentProvider,
  ProviderIntentInput,
  ProviderIntentState,
  ProviderRefundInput,
  ProviderRefundState,
  ProviderRuntimeConfig,
  ProviderSettlementLine,
  ProviderTestResult,
  ProviderWebhookEvent,
} from './payment-provider';
import { mapStripeEvent, verifyStripeSignature } from './stripe-mapping';

interface MockIntent {
  id: string;
  amount: string;
  currency: string;
  capture_method: 'automatic' | 'manual';
  status: ProviderIntentState['status'];
  captured: string;
  created: Date;
  error_code: string | null;
}

interface MockRefund {
  id: string;
  intent_id: string;
  amount: string;
  currency: string;
  created: Date;
}

const FEE_PERCENT = '0.029';

/*
 * No network, in memory (lost on restart: development and tests only).
 * Payment method tokens: "pm_card_visa" (or pm_ok*) succeeds,
 * "pm_card_chargeDeclined" (or pm_declined) is declined,
 * "pm_card_threeDSecure2Required" (or pm_3ds) needs customer action,
 * anything else is refused as invalid. Webhooks use the same signature
 * scheme as Stripe (Stripe-Signature, whsec secret) so the whole pipeline
 * can be tested with curl. Refused to be enabled when NODE_ENV=production.
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly code = 'mock';
  readonly label = 'Mock (test only)';
  readonly credentialFields = ['webhook_secret'];

  private readonly intents = new Map<string, MockIntent>();
  private readonly refunds: MockRefund[] = [];

  private state(row: MockIntent): ProviderIntentState {
    const done = row.status === 'succeeded' || row.status === 'authorized';
    const fee = new Decimal(row.captured).times(FEE_PERCENT).toDecimalPlaces(4);

    return {
      provider_intent_id: row.id,
      status: row.status,
      amount: row.amount,
      amount_captured: row.captured,
      amount_capturable: row.status === 'authorized' ? row.amount : '0.0000',
      currency: row.currency,
      client_secret: `${row.id}_secret_${randomToken(6)}`,
      next_action_url:
        row.status === 'requires_action'
          ? `https://mock.invalid/3ds/${row.id}`
          : null,
      card_brand: done ? 'visa' : null,
      card_last4: done ? '4242' : null,
      auth_code: done ? 'MOCK01' : null,
      receipt_url: null,
      fee_amount: row.status === 'succeeded' ? fee.toFixed(4) : null,
      error_code: row.error_code,
      error_message: row.error_code ? 'The card was declined (mock).' : null,
    };
  }

  private apply(
    row: MockIntent,
    token: string | null,
    confirmNow: boolean,
  ): void {
    if (!token || !confirmNow) {
      row.status = token ? 'requires_confirmation' : 'requires_payment_method';

      return;
    }

    if (token === 'pm_card_visa' || token.startsWith('pm_ok')) {
      row.error_code = null;

      if (row.capture_method === 'manual') {
        row.status = 'authorized';
      } else {
        row.status = 'succeeded';
        row.captured = row.amount;
      }

      return;
    }

    if (token === 'pm_card_threeDSecure2Required' || token === 'pm_3ds') {
      row.status = 'requires_action';

      return;
    }

    row.status = 'requires_payment_method';
    row.error_code =
      token === 'pm_card_chargeDeclined' || token === 'pm_declined'
        ? 'card_declined'
        : 'invalid_payment_method';
  }

  private get(id: string): MockIntent {
    const row = this.intents.get(id);

    if (!row)
      throw new PaymentProviderError(
        'resource_missing',
        `No such payment intent: ${id}`,
      );

    return row;
  }

  createIntent(
    _cfg: ProviderRuntimeConfig,
    input: ProviderIntentInput,
  ): Promise<ProviderIntentState> {
    const row: MockIntent = {
      id: `pi_mock_${randomToken(9)}`,
      amount: money4(input.amount),
      currency: input.currency.toUpperCase(),
      capture_method: input.capture_method,
      status: 'requires_payment_method',
      captured: '0.0000',
      created: new Date(),
      error_code: null,
    };

    this.intents.set(row.id, row);
    this.apply(row, input.payment_method, input.confirm);

    return Promise.resolve(this.state(row));
  }

  retrieveIntent(
    _cfg: ProviderRuntimeConfig,
    providerIntentId: string,
  ): Promise<ProviderIntentState> {
    return Promise.resolve(this.state(this.get(providerIntentId)));
  }

  confirmIntent(
    _cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    paymentMethod: string | null,
  ): Promise<ProviderIntentState> {
    const row = this.get(providerIntentId);

    this.apply(
      row,
      paymentMethod ??
        (row.status === 'requires_action' ? 'pm_ok_after_action' : null),
      true,
    );

    return Promise.resolve(this.state(row));
  }

  captureIntent(
    _cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    amount: string | null,
  ): Promise<ProviderIntentState> {
    const row = this.get(providerIntentId);

    if (row.status !== 'authorized') {
      throw new PaymentProviderError(
        'payment_intent_unexpected_state',
        'The payment is not waiting for capture.',
      );
    }

    row.captured = money4(amount ?? row.amount);
    row.status = 'succeeded';

    return Promise.resolve(this.state(row));
  }

  cancelIntent(
    _cfg: ProviderRuntimeConfig,
    providerIntentId: string,
  ): Promise<ProviderIntentState> {
    const row = this.get(providerIntentId);

    if (row.status === 'succeeded' || row.status === 'canceled') {
      throw new PaymentProviderError(
        'payment_intent_unexpected_state',
        'The payment can no longer be canceled.',
      );
    }

    row.status = 'canceled';

    return Promise.resolve(this.state(row));
  }

  refund(
    _cfg: ProviderRuntimeConfig,
    input: ProviderRefundInput,
  ): Promise<ProviderRefundState> {
    const row = this.get(input.provider_intent_id);

    if (row.status !== 'succeeded') {
      throw new PaymentProviderError(
        'charge_not_refundable',
        'Only a captured payment can be refunded.',
      );
    }

    const refunded = this.refunds
      .filter((r) => r.intent_id === row.id)
      .reduce((s, r) => s.plus(r.amount), new Decimal(0));

    if (refunded.plus(input.amount).gt(row.captured)) {
      throw new PaymentProviderError(
        'charge_already_refunded',
        'The refund is more than what was captured.',
      );
    }

    const refund: MockRefund = {
      id: `re_mock_${randomToken(9)}`,
      intent_id: row.id,
      amount: money4(input.amount),
      currency: row.currency,
      created: new Date(),
    };

    this.refunds.push(refund);

    return Promise.resolve({
      provider_refund_id: refund.id,
      provider_intent_id: row.id,
      status: 'succeeded',
      amount: refund.amount,
      currency: refund.currency,
      failure_code: null,
    });
  }

  parseWebhook(
    cfg: ProviderRuntimeConfig,
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): ProviderWebhookEvent {
    if (!cfg.webhook_secret) {
      throw new PaymentProviderError(
        'PAY_WEBHOOK_SECRET_NOT_SET',
        'The webhook signing secret is not set.',
      );
    }

    if (
      !verifyStripeSignature(
        rawBody,
        signatureHeader,
        cfg.webhook_secret,
        nowMs,
      )
    ) {
      throw new PaymentProviderError(
        'PAY_WEBHOOK_SIGNATURE_INVALID',
        'The webhook signature is not valid.',
      );
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new PaymentProviderError(
        'PAY_WEBHOOK_BODY_INVALID',
        'The webhook body is not JSON.',
      );
    }

    if (typeof parsed !== 'object' || parsed === null) {
      throw new PaymentProviderError(
        'PAY_WEBHOOK_BODY_INVALID',
        'The webhook body is not JSON.',
      );
    }

    return mapStripeEvent(parsed as Record<string, unknown>);
  }

  listSettlementLines(
    _cfg: ProviderRuntimeConfig,
    from: Date,
    to: Date,
  ): Promise<ProviderSettlementLine[]> {
    const lines: ProviderSettlementLine[] = [];

    for (const row of this.intents.values()) {
      if (row.status !== 'succeeded' || row.created < from || row.created > to)
        continue;

      const fee = new Decimal(row.captured)
        .times(FEE_PERCENT)
        .toDecimalPlaces(4);

      lines.push({
        txn_id: `txn_${row.id}`,
        ref: row.id,
        kind: 'charge',
        gross: row.captured,
        fee: fee.toFixed(4),
        net: new Decimal(row.captured).minus(fee).toFixed(4),
        currency: row.currency,
        occurred_at: row.created,
      });
    }

    for (const r of this.refunds) {
      if (r.created < from || r.created > to) continue;

      lines.push({
        txn_id: `txn_${r.id}`,
        ref: r.id,
        kind: 'refund',
        gross: new Decimal(r.amount).negated().toFixed(4),
        fee: '0.0000',
        net: new Decimal(r.amount).negated().toFixed(4),
        currency: r.currency,
        occurred_at: r.created,
      });
    }

    return Promise.resolve(lines);
  }

  testConnection(): Promise<ProviderTestResult> {
    return Promise.resolve({
      ok: true,
      message: 'Mock provider (no network).',
    });
  }
}

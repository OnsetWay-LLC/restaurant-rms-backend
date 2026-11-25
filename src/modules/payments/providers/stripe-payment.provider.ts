import { Inject, Injectable } from '@nestjs/common';

import type { HttpClient } from '../../einvoicing/common/http-client';
import {
  AmountError,
  asRecord,
  str,
  toMinor,
  truncate,
} from '../common/pay-util';
import { PAY_HTTP_CLIENT, errorMessage } from '../payments.constants';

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
import {
  mapStripeBalanceTransaction,
  mapStripeEvent,
  mapStripeIntent,
  mapStripeRefund,
  verifyStripeSignature,
} from './stripe-mapping';

const BASE = 'https://api.stripe.com/v1';
const TIMEOUT_MS = 20000;
const MAX_SETTLEMENT_PAGES = 20;

type Pairs = [string, string][];

interface StripeResponse {
  status: number;
  json: Record<string, unknown> | null;
}

/* what we ask Stripe to expand so one call returns card details + fee */
const INTENT_EXPAND: Pairs = [
  ['expand[]', 'latest_charge'],
  ['expand[]', 'latest_charge.balance_transaction'],
];

function encode(pairs: Pairs): string {
  return pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

/*
 * Stripe adapter over the Node global fetch (through the injected
 * HttpClient). Card data never passes here: the browser / terminal creates a
 * PaymentMethod ("pm_...") with Stripe's own SDK and we only see its id.
 * Keys: secret key (sk_...) and the endpoint signing secret (whsec_...) are
 * stored encrypted in pay_provider_configs.
 */
@Injectable()
export class StripePaymentProvider implements PaymentProvider {
  readonly code = 'stripe';
  readonly label = 'Stripe';
  readonly credentialFields = [
    'secret_key',
    'webhook_secret',
    'publishable_key',
  ];

  constructor(@Inject(PAY_HTTP_CLIENT) private readonly http: HttpClient) {}

  private async call(
    cfg: ProviderRuntimeConfig,
    method: 'GET' | 'POST',
    path: string,
    pairs: Pairs,
    idempotencyKey?: string,
  ): Promise<StripeResponse> {
    if (!cfg.secret_key) {
      throw new PaymentProviderError(
        'PAY_PROVIDER_NOT_CONFIGURED',
        'The Stripe secret key is not set.',
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.secret_key}`,
      'Stripe-Version': '2024-06-20',
      Accept: 'application/json',
    };

    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    let url = `${BASE}${path}`;
    let body: string | undefined;

    if (method === 'GET') {
      if (pairs.length > 0) url = `${url}?${encode(pairs)}`;
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = encode(pairs);
    }

    try {
      const response = await this.http.request({
        method,
        url,
        headers,
        body,
        timeout_ms: TIMEOUT_MS,
      });
      let json: Record<string, unknown> | null = null;

      try {
        json = asRecord(JSON.parse(response.body) as unknown);
      } catch {
        json = null;
      }

      if (response.status >= 500) {
        throw new PaymentProviderError(
          'PAY_PROVIDER_UNAVAILABLE',
          `Stripe answered ${response.status}.`,
          true,
        );
      }

      return { status: response.status, json };
    } catch (error) {
      if (error instanceof PaymentProviderError) throw error;

      throw new PaymentProviderError(
        'PAY_PROVIDER_UNREACHABLE',
        `Stripe could not be reached: ${truncate(errorMessage(error), 200)}`,
        true,
      );
    }
  }

  /* a 2xx body is the object; a 4xx card error carries the intent, other 4xx throw */
  private intentFrom(res: StripeResponse): ProviderIntentState {
    if (res.status < 400 && res.json) return mapStripeIntent(res.json);

    const err = asRecord(res.json?.error);
    const intent = asRecord(err?.payment_intent);

    if (intent) {
      const state = mapStripeIntent(intent);

      state.error_code =
        str(err?.decline_code) ??
        str(err?.code) ??
        state.error_code ??
        'card_error';
      state.error_message = str(err?.message) ?? state.error_message;

      return state;
    }

    throw new PaymentProviderError(
      str(err?.code) ?? 'PAY_PROVIDER_REJECTED',
      truncate(str(err?.message) ?? `Stripe answered ${res.status}.`, 300),
    );
  }

  async createIntent(
    cfg: ProviderRuntimeConfig,
    input: ProviderIntentInput,
  ): Promise<ProviderIntentState> {
    let minor: string;

    try {
      minor = toMinor(input.amount, input.currency);
    } catch (error) {
      if (error instanceof AmountError) {
        throw new PaymentProviderError(error.code, error.message);
      }

      throw error;
    }

    const pairs: Pairs = [
      ['amount', minor],
      ['currency', input.currency.toLowerCase()],
      ['capture_method', input.capture_method],
      ['automatic_payment_methods[enabled]', 'true'],
    ];

    if (input.description) pairs.push(['description', input.description]);

    for (const [k, v] of Object.entries(input.metadata)) {
      pairs.push([`metadata[${k}]`, v]);
    }

    if (input.payment_method?.startsWith('tok_')) {
      /* a one-time card token (Stripe.js / legacy checkout) instead of a pm_ id */
      pairs.push(['payment_method_data[type]', 'card']);
      pairs.push(['payment_method_data[card][token]', input.payment_method]);
    } else if (input.payment_method) {
      pairs.push(['payment_method', input.payment_method]);
    }

    if (input.confirm && input.payment_method) {
      pairs.push(['confirm', 'true']);

      if (input.return_url) pairs.push(['return_url', input.return_url]);
      else pairs.push(['automatic_payment_methods[allow_redirects]', 'never']);
    }

    pairs.push(...INTENT_EXPAND);

    return this.intentFrom(
      await this.call(
        cfg,
        'POST',
        '/payment_intents',
        pairs,
        input.idempotency_key,
      ),
    );
  }

  async retrieveIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
  ): Promise<ProviderIntentState> {
    return this.intentFrom(
      await this.call(
        cfg,
        'GET',
        `/payment_intents/${encodeURIComponent(providerIntentId)}`,
        [...INTENT_EXPAND],
      ),
    );
  }

  async confirmIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    paymentMethod: string | null,
    returnUrl: string | null,
  ): Promise<ProviderIntentState> {
    const pairs: Pairs = [];

    if (paymentMethod) pairs.push(['payment_method', paymentMethod]);

    if (returnUrl) pairs.push(['return_url', returnUrl]);
    else pairs.push(['automatic_payment_methods[allow_redirects]', 'never']);

    pairs.push(...INTENT_EXPAND);

    return this.intentFrom(
      await this.call(
        cfg,
        'POST',
        `/payment_intents/${encodeURIComponent(providerIntentId)}/confirm`,
        pairs,
      ),
    );
  }

  async captureIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    amount: string | null,
    currency: string,
    idempotencyKey: string,
  ): Promise<ProviderIntentState> {
    const pairs: Pairs = [];

    if (amount) pairs.push(['amount_to_capture', toMinor(amount, currency)]);

    pairs.push(...INTENT_EXPAND);

    return this.intentFrom(
      await this.call(
        cfg,
        'POST',
        `/payment_intents/${encodeURIComponent(providerIntentId)}/capture`,
        pairs,
        idempotencyKey,
      ),
    );
  }

  async cancelIntent(
    cfg: ProviderRuntimeConfig,
    providerIntentId: string,
    idempotencyKey: string,
  ): Promise<ProviderIntentState> {
    return this.intentFrom(
      await this.call(
        cfg,
        'POST',
        `/payment_intents/${encodeURIComponent(providerIntentId)}/cancel`,
        [],
        idempotencyKey,
      ),
    );
  }

  async refund(
    cfg: ProviderRuntimeConfig,
    input: ProviderRefundInput,
  ): Promise<ProviderRefundState> {
    const pairs: Pairs = [
      ['payment_intent', input.provider_intent_id],
      ['amount', toMinor(input.amount, input.currency)],
    ];

    if (input.reason) pairs.push(['reason', input.reason]);

    for (const [k, v] of Object.entries(input.metadata)) {
      pairs.push([`metadata[${k}]`, v]);
    }

    const res = await this.call(
      cfg,
      'POST',
      '/refunds',
      pairs,
      input.idempotency_key,
    );

    if (res.status >= 400 || !res.json) {
      const err = asRecord(res.json?.error);

      throw new PaymentProviderError(
        str(err?.code) ?? 'PAY_REFUND_REJECTED',
        truncate(str(err?.message) ?? `Stripe answered ${res.status}.`, 300),
      );
    }

    return mapStripeRefund(res.json);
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

    let parsed: Record<string, unknown> | null;

    try {
      parsed = asRecord(JSON.parse(rawBody) as unknown);
    } catch {
      parsed = null;
    }

    if (!parsed) {
      throw new PaymentProviderError(
        'PAY_WEBHOOK_BODY_INVALID',
        'The webhook body is not JSON.',
      );
    }

    return mapStripeEvent(parsed);
  }

  async listSettlementLines(
    cfg: ProviderRuntimeConfig,
    from: Date,
    to: Date,
  ): Promise<ProviderSettlementLine[]> {
    const lines: ProviderSettlementLine[] = [];
    let startingAfter: string | null = null;

    for (let page = 0; page < MAX_SETTLEMENT_PAGES; page += 1) {
      const pairs: Pairs = [
        ['limit', '100'],
        ['created[gte]', String(Math.floor(from.getTime() / 1000))],
        ['created[lte]', String(Math.floor(to.getTime() / 1000))],
        ['expand[]', 'data.source'],
      ];

      if (startingAfter) pairs.push(['starting_after', startingAfter]);

      const res = await this.call(cfg, 'GET', '/balance_transactions', pairs);

      if (res.status >= 400 || !res.json) {
        const err = asRecord(res.json?.error);

        throw new PaymentProviderError(
          str(err?.code) ?? 'PAY_SETTLEMENT_FAILED',
          truncate(str(err?.message) ?? `Stripe answered ${res.status}.`, 300),
        );
      }

      const data = Array.isArray(res.json.data)
        ? (res.json.data as unknown[])
        : [];

      for (const item of data) {
        const obj = asRecord(item);
        const line = obj ? mapStripeBalanceTransaction(obj) : null;

        if (line) lines.push(line);
      }

      const last = asRecord(data[data.length - 1]);

      if (res.json.has_more === true && str(last?.id))
        startingAfter = str(last?.id);
      else break;
    }

    return lines;
  }

  async testConnection(
    cfg: ProviderRuntimeConfig,
  ): Promise<ProviderTestResult> {
    try {
      const res = await this.call(cfg, 'GET', '/balance', []);

      if (res.status >= 400) {
        const err = asRecord(res.json?.error);

        return {
          ok: false,
          message: truncate(
            str(err?.message) ?? `Stripe answered ${res.status}.`,
            300,
          ),
        };
      }

      const live = res.json?.livemode === true;

      if ((cfg.mode === 'live') !== live) {
        return {
          ok: false,
          message: `The key is a ${live ? 'live' : 'test'} key but the config mode is ${cfg.mode}.`,
        };
      }

      return {
        ok: true,
        message: `Connected to Stripe (${live ? 'live' : 'test'} mode).`,
      };
    } catch (error) {
      return { ok: false, message: truncate(errorMessage(error), 300) };
    }
  }
}

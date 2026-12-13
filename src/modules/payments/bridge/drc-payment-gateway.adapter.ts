import { Injectable, Logger } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { MockPaymentGateway } from '../../direct-channels/providers/drc-providers';
import type {
  ChargeInput,
  ChargeResult,
  PaymentGateway,
} from '../../direct-channels/providers/drc-providers';
import { PayConfigService } from '../config/pay-config.service';
import { PayIntentsService } from '../intents/pay-intents.service';
import { APP, errorMessage } from '../payments.constants';
import type { IntentRow } from '../payments.types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

/* the DRC checkout test tokens keep working with the mock provider */
function providerToken(providerCode: string, token: string): string {
  if (providerCode !== 'mock') return token;
  if (token === 'tok_success' || token.startsWith('tok_ok'))
    return 'pm_card_visa';
  if (token === 'tok_declined') return 'pm_card_chargeDeclined';

  return token;
}

/*
 * D17: with NO payment provider enabled, a development / test run still needs
 * the online checkout to work: tok_success pays, tok_declined is refused with
 * card_declined (the built-in mock, no network). Never in production, and a
 * configured provider is never replaced by it. DRC_DEV_MOCK_GATEWAY=false
 * turns it off.
 */
function devMockAllowed(): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.DRC_DEV_MOCK_GATEWAY !== 'false'
  );
}

export interface StartedOnlinePayment {
  intent_id: string;
  status: string;
  /* given to the browser so the provider SDK can confirm / run 3-D Secure */
  client_secret: string | null;
  next_action_url: string | null;
  publishable_key: string | null;
  idempotent_replay: boolean;
}

export interface OnlinePaymentStatus {
  intent_id: string;
  status: string;
  paid: boolean;
  amount: string;
  currency: string;
}

/*
 * DRC checkout online payment (N1_PAY): implements the DRC PaymentGateway
 * port on top of the payment provider layer. If no provider is enabled it
 * answers "declined / no_provider" so DRC never charges silently. 3-D Secure
 * (requires_action) is not possible in this one-call port: the order is
 * declined with error_code "requires_action" (deferred, see NOTES.md).
 */
@Injectable()
export class PayDrcGatewayAdapter implements PaymentGateway {
  private readonly logger = new Logger(PayDrcGatewayAdapter.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configs: PayConfigService,
    private readonly intents: PayIntentsService,
  ) {}

  async charge(input: ChargeInput): Promise<ChargeResult> {
    try {
      let config;

      try {
        config = await this.configs.resolveEnabled(null);
      } catch (error) {
        if (!devMockAllowed()) throw error;

        this.logger.warn(
          'no payment provider is enabled: using the built-in dev mock (tok_success / tok_declined)',
        );

        return await new MockPaymentGateway().charge(input);
      }

      const view = await this.intents.create(
        {
          amount: input.amount,
          currency: input.currency,
          source_type: UUID.test(input.reference) ? 'drc_order' : 'manual',
          source_id: UUID.test(input.reference) ? input.reference : undefined,
          description: `Online order ${input.reference}`.slice(0, 250),
          payment_method: providerToken(config.provider_code, input.token),
          confirm: true,
          idempotency_key: `drc:${input.reference}`
            .padEnd(8, '_')
            .slice(0, 100),
          metadata: { drc_reference: input.reference, flow: 'sync' },
        },
        null,
        null,
      );

      if (view.status === 'succeeded') {
        return {
          status: 'succeeded',
          gateway: view.provider_code,
          gateway_ref: view.provider_intent_id,
          error_code: null,
        };
      }

      /* leave nothing hanging at the provider */
      if (view.status !== 'canceled' && view.status !== 'failed') {
        await this.intents
          .cancel(view.id, {}, ALL_BRANCHES)
          .catch((error: unknown) => {
            this.logger.warn(
              `could not cancel ${view.id}: ${errorMessage(error)}`,
            );
          });
      }

      return {
        status: 'declined',
        gateway: view.provider_code,
        gateway_ref: view.provider_intent_id,
        error_code: view.last_error_code ?? view.status,
      };
    } catch (error) {
      this.logger.warn(`DRC charge failed: ${errorMessage(error)}`);

      return {
        status: 'declined',
        gateway: 'none',
        gateway_ref: null,
        error_code: 'gateway_error',
      };
    }
  }

  async refund(gatewayRef: string, amount: string): Promise<ChargeResult> {
    /* a payment made through the dev mock has no intent to refund at a provider */
    if (devMockAllowed() && gatewayRef.startsWith('mock_')) {
      return new MockPaymentGateway().refund(gatewayRef);
    }

    try {
      const intent = await this.databaseService
        .getConnection()('pay_intents')
        .withSchema(APP)
        .where({ provider_intent_id: gatewayRef })
        .select<IntentRow[]>('*')
        .first();

      if (!intent) {
        return {
          status: 'declined',
          gateway: 'none',
          gateway_ref: null,
          error_code: 'unknown_payment',
        };
      }

      const result = await this.intents.refund(
        intent.id,
        {
          amount,
          reason: 'requested_by_customer',
          idempotency_key: `drc_refund:${gatewayRef}:${amount}`.slice(0, 100),
        },
        null,
        ALL_BRANCHES,
      );

      return {
        status: result.refund.status === 'failed' ? 'declined' : 'succeeded',
        gateway: intent.provider_code,
        gateway_ref: result.refund.provider_refund_id,
        error_code: result.refund.failure_code,
      };
    } catch (error) {
      this.logger.warn(`DRC refund failed: ${errorMessage(error)}`);

      return {
        status: 'declined',
        gateway: 'none',
        gateway_ref: null,
        error_code: 'gateway_error',
      };
    }
  }

  /*
   * Two-step flow with 3-D Secure (FR-PAY-019): DRC calls this to create the
   * payment, returns client_secret to the browser, the browser confirms with
   * the provider SDK, then DRC reads statusOf() (or the webhook already moved
   * the intent to succeeded).
   */
  async startOnlinePayment(args: {
    reference: string;
    amount: string;
    currency: string;
    drc_order_id?: string;
    customer_id?: string | null;
    idempotency_key: string;
  }): Promise<StartedOnlinePayment> {
    const config = await this.configs.resolveEnabled(null);
    const view = await this.intents.create(
      {
        amount: args.amount,
        currency: args.currency,
        source_type: args.drc_order_id ? 'drc_order' : 'manual',
        source_id: args.drc_order_id,
        customer_id: args.customer_id ?? undefined,
        description: `Online order ${args.reference}`.slice(0, 250),
        idempotency_key: args.idempotency_key,
        metadata: { drc_reference: args.reference },
      },
      null,
      null,
    );

    return {
      intent_id: view.id,
      status: view.status,
      client_secret: view.client_secret,
      next_action_url: view.next_action_url,
      publishable_key: config.publishable_key,
      idempotent_replay: view.idempotent_replay,
    };
  }

  async statusOf(intentId: string): Promise<OnlinePaymentStatus> {
    const view = await this.intents.refresh(intentId, ALL_BRANCHES);

    return {
      intent_id: view.id,
      status: view.status,
      paid: view.status === 'succeeded',
      amount: view.amount,
      currency: view.currency,
    };
  }
}

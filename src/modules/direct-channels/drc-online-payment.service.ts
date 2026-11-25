import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { PayDrcGatewayAdapter } from '../payments/bridge/drc-payment-gateway.adapter';
import type { StartedOnlinePayment } from '../payments/bridge/drc-payment-gateway.adapter';
import { PayIntentEvents } from '../payments/intents/pay-intent-events';
import { PayIntentsService } from '../payments/intents/pay-intents.service';
import type { IntentRow } from '../payments/payments.types';

import { DrcOrdersService } from './drc-orders.service';
import { DrcPosBridgeService } from './drc-pos-bridge.service';
import { DrcSettingsService } from './drc-settings.service';
import { APP, errorMessage } from './drc.constants';
import type { DrcSessionContext } from './drc.types';

const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

interface PayableOrder {
  id: string;
  order_no: string;
  branch_id: string;
  customer_id: string | null;
  status: string;
  payment_method: string;
  payment_status: string;
  total: string;
  currency_code: string | null;
  scheduled_for: Date | null;
}

export interface OnlinePaymentState {
  order_id: string;
  order_status: string;
  payment_status: string;
  paid: boolean;
  intent_id: string | null;
  intent_status: string | null;
}

/*
 * N1_PAY - checkout with the provider SDK (3-D Secure, Apple/Google Pay):
 * checkout with provider_sdk=true creates the order as pending_payment; the
 * customer starts the payment here, the browser confirms with the provider,
 * and the order becomes paid when the intent succeeds (refresh by the
 * customer OR the provider webhook, whichever comes first - idempotent).
 * The one-call token checkout (payment_token) is unchanged.
 */
@Injectable()
export class DrcOnlinePaymentService implements OnModuleInit {
  private readonly logger = new Logger(DrcOnlinePaymentService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: DrcOrdersService,
    private readonly adapter: PayDrcGatewayAdapter,
    private readonly intents: PayIntentsService,
    private readonly events: PayIntentEvents,
    private readonly bridge: DrcPosBridgeService,
    private readonly settings: DrcSettingsService,
  ) {}

  onModuleInit(): void {
    this.events.onSucceeded((intent) => this.onIntentSucceeded(intent));
  }

  private db() {
    return this.databaseService.getConnection();
  }

  private async load(id: string): Promise<PayableOrder> {
    const row = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id })
      .select<PayableOrder[]>(
        'id',
        'order_no',
        'branch_id',
        'customer_id',
        'status',
        'payment_method',
        'payment_status',
        'total',
        'currency_code',
        'scheduled_for',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The order was not found.',
      });
    }

    return row;
  }

  async start(
    id: string,
    session: DrcSessionContext,
  ): Promise<StartedOnlinePayment> {
    await this.orders.detailFor(
      id,
      session,
    ); /* ownership: 404 for someone else's order */

    const order = await this.load(id);
    const open =
      order.payment_method === 'online' &&
      (order.payment_status === 'pending' ||
        order.payment_status === 'failed') &&
      (order.status === 'pending_payment' || order.status === 'payment_failed');

    if (!open) {
      throw new ConflictException({
        code: 'DRC_ORDER_NOT_PAYABLE',
        message: 'This order is not waiting for an online payment.',
      });
    }

    const started = await this.adapter.startOnlinePayment({
      reference: order.order_no,
      amount: order.total,
      currency: order.currency_code ?? '',
      drc_order_id: order.id,
      customer_id: order.customer_id,
      idempotency_key: `drc-online:${order.id}`,
    });

    /* a replay does not repeat the secret: ask the provider state again */
    if (started.client_secret === null && started.status !== 'succeeded') {
      const view = await this.intents.refresh(started.intent_id, ALL_BRANCHES);

      return {
        ...started,
        client_secret: view.client_secret,
        next_action_url: view.next_action_url,
      };
    }

    return started;
  }

  async state(
    id: string,
    session: DrcSessionContext,
  ): Promise<OnlinePaymentState> {
    await this.orders.detailFor(id, session);

    const intent = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ source_type: 'drc_order', source_id: id })
      .orderBy('created_at', 'desc')
      .select<IntentRow[]>('*')
      .first();

    /* refresh asks the provider; a success marks the order paid through the listener */
    const intentStatus = intent
      ? (await this.adapter.statusOf(intent.id)).status
      : null;
    const order = await this.load(id);

    return {
      order_id: order.id,
      order_status: order.status,
      payment_status: order.payment_status,
      paid: order.payment_status === 'paid',
      intent_id: intent?.id ?? null,
      intent_status: intentStatus,
    };
  }

  /* listener: webhook / refresh / confirm moved an intent to succeeded */
  private async onIntentSucceeded(intent: IntentRow): Promise<void> {
    if (intent.source_type !== 'drc_order' || !intent.source_id) return;

    /* the one-call checkout records its own payment row */
    if (intent.metadata?.flow === 'sync') return;

    const updated = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: intent.source_id, payment_method: 'online' })
      .whereIn('payment_status', ['pending', 'failed'])
      .whereIn('status', ['pending_payment', 'payment_failed'])
      .update({
        status: 'placed',
        payment_status: 'paid',
        updated_at: new Date(),
      })
      .returning<
        { id: string; branch_id: string; scheduled_for: Date | null }[]
      >(['id', 'branch_id', 'scheduled_for']);

    if (updated.length === 0) return;

    const order = updated[0];

    await this.db()('drc_payments').withSchema(APP).insert({
      order_id: order.id,
      method: 'online',
      kind: 'charge',
      amount: intent.amount_captured,
      currency_code: intent.currency,
      status: 'succeeded',
      gateway: intent.provider_code,
      gateway_ref: intent.provider_intent_id,
      error_code: null,
    });

    try {
      const settings = await this.settings.get(order.branch_id);
      const lead = settings.min_prep_minutes * 60_000;

      if (
        !order.scheduled_for ||
        order.scheduled_for.getTime() <= Date.now() + lead
      ) {
        await this.bridge.push(order.id);
      }
    } catch (error) {
      /* the DRC job pushes placed orders that are due */
      this.logger.warn(
        `order ${order.id} paid but POS push deferred: ${errorMessage(error)}`,
      );
    }
  }
}

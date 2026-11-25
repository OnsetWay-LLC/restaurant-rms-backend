import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { PayIntentsService } from '../intents/pay-intents.service';
import { APP } from '../payments.constants';
import type { IntentRow, RefundRow } from '../payments.types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOLERANCE = '0.0005';
const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

export interface PosCardVerification {
  intent_id: string;
  provider_code: string;
  provider_intent_id: string | null;
  card_brand: string | null;
  card_last4: string | null;
  auth_code: string | null;
}

export interface PosCardRefund {
  intent_id: string;
  refund: RefundRow;
}

/*
 * The only surface POS needs (the lead wires the calls, see NOTES.md).
 * Both methods are safe no-ops for a reference that is not one of our
 * intents, so cards typed in by hand keep working exactly as before.
 */
@Injectable()
export class PayPosBridgeService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly intents: PayIntentsService,
  ) {}

  /*
   * POS card payment guard. `reference` is what the cashier / terminal sent
   * in the payment (our intent id or the provider id "pi_..."). Returns null
   * when it is not an intent of ours. Throws when it is, but cannot be used
   * for this order and amount.
   */
  async verifyForPos(
    trx: Knex.Transaction,
    args: { reference: string; orderId: string; amount: string },
  ): Promise<PosCardVerification | null> {
    const q = trx('pay_intents').withSchema(APP).forUpdate();

    if (UUID.test(args.reference)) void q.where({ id: args.reference });
    else void q.where({ provider_intent_id: args.reference });

    const intent = await q.select<IntentRow[]>('*').first();

    if (!intent) return null;

    const fromDrc = intent.source_type === 'drc_order';

    if (fromDrc) {
      /* online order: DRC posts the card payment on the POS order it handed over */
      const drc = await trx('drc_orders')
        .withSchema(APP)
        .where({ id: intent.source_id })
        .select<{ pos_order_id: string | null }[]>('pos_order_id')
        .first();

      if (!drc || drc.pos_order_id !== args.orderId) {
        throw new UnprocessableEntityException({
          code: 'PAY_INTENT_ORDER_MISMATCH',
          message: 'This card payment belongs to another order.',
        });
      }
    } else if (
      intent.source_type !== 'pos_order' ||
      intent.source_id !== args.orderId
    ) {
      throw new UnprocessableEntityException({
        code: 'PAY_INTENT_ORDER_MISMATCH',
        message: 'This card payment belongs to another order.',
      });
    }

    if (intent.status !== 'succeeded') {
      throw new UnprocessableEntityException({
        code: 'PAY_INTENT_NOT_PAID',
        message: `The card payment is ${intent.status}; it must be succeeded before the POS payment is recorded.`,
        intent_status: intent.status,
      });
    }

    if (intent.pos_payment_id) {
      throw new ConflictException({
        code: 'PAY_INTENT_ALREADY_USED',
        message: 'This card payment was already recorded on a POS payment.',
      });
    }

    /* online orders may post less than charged (delivery fee is not a POS line) */
    const diff = new Decimal(intent.amount_captured).minus(args.amount);
    const mismatch = fromDrc
      ? diff.lt(`-${TOLERANCE}`)
      : diff.abs().gt(TOLERANCE);

    if (mismatch) {
      throw new UnprocessableEntityException({
        code: 'PAY_INTENT_AMOUNT_MISMATCH',
        message:
          'The POS payment amount differs from the amount the card was charged.',
        charged: intent.amount_captured,
      });
    }

    return {
      intent_id: intent.id,
      provider_code: intent.provider_code,
      provider_intent_id: intent.provider_intent_id,
      card_brand: intent.card_brand,
      card_last4: intent.card_last4,
      auth_code: intent.auth_code,
    };
  }

  /* after the POS row exists: closes the loop (one intent = one POS payment) */
  async linkPosPayment(
    trx: Knex.Transaction,
    intentId: string,
    posPaymentId: string,
  ): Promise<void> {
    await trx('pay_intents')
      .withSchema(APP)
      .where({ id: intentId })
      .update({ pos_payment_id: posPaymentId, updated_at: new Date() });
  }

  /*
   * POS refund to the original card, found from the order (the refund has no
   * payment id). `reference` may be the intent id or provider id. With no
   * reference the card intents linked to the order are tried in order and the
   * first with enough refundable balance is used. Returns null when the order
   * has no card intent of ours (manual card entry -> nothing to do).
   * Throws PAY_REFUND_FAILED when the provider refuses.
   */
  async refundForPosOrder(
    orderId: string,
    reference: string | null,
    amount: string,
    key: string,
    userId: string | null,
  ): Promise<PosCardRefund | null> {
    const q = this.databaseService
      .getConnection()('pay_intents')
      .withSchema(APP)
      .whereNotNull('pos_payment_id')
      .whereIn('status', ['succeeded'])
      .orderBy('created_at');

    const posPaymentIds = await this.databaseService
      .getConnection()('pos_payments')
      .withSchema(APP)
      .where({ order_id: orderId, method: 'card' })
      .select<{ id: string }[]>('id');

    if (posPaymentIds.length === 0) return null;
    void q.whereIn(
      'pos_payment_id',
      posPaymentIds.map((p) => p.id),
    );

    const all = await q.select<IntentRow[]>('*');
    /* a typed slip number matches nothing: then every card payment of the order is a candidate */
    const named = reference
      ? all.filter(
          (c) => c.id === reference || c.provider_intent_id === reference,
        )
      : [];
    const candidates = named.length > 0 ? named : all;
    const wanted = new Decimal(amount);
    const intent = candidates.find((c) =>
      new Decimal(c.amount_captured)
        .minus(c.amount_refunded)
        .plus(TOLERANCE)
        .gte(wanted),
    );

    if (!intent) {
      if (candidates.length === 0) return null;

      throw new UnprocessableEntityException({
        code: 'PAY_REFUND_EXCEEDS_PAID',
        message:
          'No single card payment of this order has enough left to refund this amount; split the refund.',
      });
    }

    const result = await this.intents.refund(
      intent.id,
      {
        amount,
        reason: 'requested_by_customer',
        idempotency_key: key.padEnd(8, '_').slice(0, 100),
      },
      userId,
      ALL_BRANCHES,
    );

    if (result.refund.status === 'failed') {
      throw new UnprocessableEntityException({
        code: 'PAY_REFUND_FAILED',
        message: 'The card refund was refused by the payment provider.',
        failure_code: result.refund.failure_code,
      });
    }

    return { intent_id: intent.id, refund: result.refund };
  }

  /*
   * POS refund of a card payment: money goes back through the provider.
   * Returns null when the POS payment has no intent (manual card entry).
   */
  async refundForPosPayment(
    posPaymentId: string,
    amount: string,
    key: string,
    userId: string | null,
  ): Promise<PosCardRefund | null> {
    const intent = await this.databaseService
      .getConnection()('pay_intents')
      .withSchema(APP)
      .where({ pos_payment_id: posPaymentId })
      .select<IntentRow[]>('*')
      .first();

    if (!intent) return null;

    const result = await this.intents.refund(
      intent.id,
      {
        amount,
        reason: 'requested_by_customer',
        idempotency_key: key.padEnd(8, '_'),
      },
      userId,
      ALL_BRANCHES,
    );

    return { intent_id: intent.id, refund: result.refund };
  }
}

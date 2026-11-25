import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { AuthorizationContextService } from '../../auth/authorization/authorization-context.service';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { PaymentsService } from '../pos/orders/payments.service';

import { DrcSettingsService } from './drc-settings.service';
import { APP, errorCode, errorMessage } from './drc.constants';

const MAX_ATTEMPTS = 20;

interface OrderForPayment {
  id: string;
  order_no: string;
  branch_id: string;
  customer_id: string | null;
  pos_order_id: string | null;
  payment_method: 'cod' | 'online';
  payment_status: string;
  status: string;
  total: string;
}

export interface SettlementRow {
  id: string;
  order_id: string;
  pos_order_id: string;
  kind: 'online' | 'cod';
  method: string;
  charged_amount: string;
  posted_amount: string | null;
  difference: string | null;
  status: 'posted' | 'failed';
  attempts: number;
  error: string | null;
  posted_at: Date | null;
  updated_at: Date;
}

export interface SettleResult {
  state: 'posted' | 'failed' | 'waiting_pos' | 'not_due' | 'already_posted';
  settlement: SettlementRow | null;
}

/*
 * N8_MISC / FR-DRC-007 - the money of an online order enters the POS ledger.
 * The POS order is paid through the normal PaymentsService as the branch's
 * online service employee on the online terminal:
 *  - online card payment (gateway charge succeeded): method "card" with the
 *    gateway reference. Runs by the job as soon as the order is in the POS.
 *  - cash on delivery: staff confirms the collection
 *    (POST direct/orders/:id/actions/cod-collected); method "cash" into the
 *    open cash session of the chosen terminal.
 * Every POS payment issues the invoice and the journal entries exactly like
 * a counter sale, so accounting/e-invoice/loyalty follow. If the POS bill is
 * lower than what the customer paid (the delivery fee is not a POS line),
 * only the POS remaining is posted and the difference is stored.
 */
@Injectable()
export class DrcPaymentPostingService {
  private readonly logger = new Logger(DrcPaymentPostingService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
    private readonly authContext: AuthorizationContextService,
    private readonly payments: PaymentsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* staff: the driver / branch confirms the cash was collected */
  async codCollected(
    orderId: string,
    terminalId?: string,
  ): Promise<SettleResult> {
    const order = await this.order(orderId);

    if (order.payment_method !== 'cod') {
      throw new ConflictException({
        code: 'DRC_NOT_COD',
        message: 'This order was paid online.',
      });
    }

    if (order.status !== 'placed') {
      throw new ConflictException({
        code: 'DRC_ORDER_NOT_PLACED',
        message: `The order is ${order.status}.`,
      });
    }

    if (order.payment_status === 'cod_due') {
      await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id: orderId, payment_status: 'cod_due' })
        .update({ payment_status: 'cod_collected', updated_at: new Date() });
    }

    return this.settle(orderId, terminalId);
  }

  async settle(
    orderId: string,
    terminalOverride?: string,
  ): Promise<SettleResult> {
    const order = await this.order(orderId);
    const existing = await this.settlementOf(orderId);

    if (existing?.status === 'posted')
      return { state: 'already_posted', settlement: existing };

    const online =
      order.payment_method === 'online' && order.payment_status === 'paid';
    const cod =
      order.payment_method === 'cod' &&
      order.payment_status === 'cod_collected';

    if (!online && !cod) return { state: 'not_due', settlement: existing };

    if (!order.pos_order_id)
      return { state: 'waiting_pos', settlement: existing };

    const settings = await this.settings.get(order.branch_id);
    const terminalId = terminalOverride ?? settings.pos_terminal_id;

    if (!terminalId || !settings.pos_user_id) {
      return this.fail(
        order,
        online ? 'online' : 'cod',
        'DRC_POS_NOT_CONFIGURED',
        existing,
      );
    }

    const authorization = await this.authContext.getContext(
      settings.pos_user_id,
    );
    const user = {
      claims: { sub: settings.pos_user_id },
      authorization,
    } as unknown as AuthenticatedUserContext;
    const scope: DataScope = {
      all_branches: authorization.has_tenant_scope,
      branch_ids: authorization.allowed_branches,
      excluded_branch_ids: [],
    };
    const charge = online
      ? await this.db()('drc_payments')
          .withSchema(APP)
          .where({ order_id: orderId, kind: 'charge', status: 'succeeded' })
          .select<{ gateway_ref: string | null }[]>('gateway_ref')
          .first()
      : undefined;
    const method = online ? 'card' : 'cash';
    const charged = new Decimal(order.total);
    let amount = charged;

    try {
      try {
        await this.payments.pay(
          order.pos_order_id,
          {
            terminal_id: terminalId,
            method,
            amount: Number(amount.toFixed(3)),
            reference: online
              ? (charge?.gateway_ref ?? `online-${order.order_no}`)
              : undefined,
            customer_id: order.customer_id ?? undefined,
            client_generated_id: `drc:${order.order_no}`.slice(0, 64),
          },
          user,
          scope,
        );
      } catch (error) {
        const remaining = this.remainingOf(error);

        if (
          errorCode(error) !== 'POS_OVERPAYMENT' ||
          remaining === null ||
          !remaining.gt(0)
        )
          throw error;

        /* the POS bill is lower than the online total (delivery fee): post what the POS owes */
        amount = remaining;
        await this.payments.pay(
          order.pos_order_id,
          {
            terminal_id: terminalId,
            method,
            amount: Number(amount.toFixed(3)),
            reference: online
              ? (charge?.gateway_ref ?? `online-${order.order_no}`)
              : undefined,
            customer_id: order.customer_id ?? undefined,
            client_generated_id: `drc:${order.order_no}`.slice(0, 64),
          },
          user,
          scope,
        );
      }
    } catch (error) {
      if (error instanceof HttpException || error instanceof Error) {
        return this.fail(
          order,
          online ? 'online' : 'cod',
          `${errorCode(error)}: ${errorMessage(error)}`.slice(0, 300),
          existing,
        );
      }

      throw error;
    }

    const payment = await this.db()('pos_payments')
      .withSchema(APP)
      .where({
        terminal_id: terminalId,
        client_generated_id: `drc:${order.order_no}`.slice(0, 64),
      })
      .select<{ id: string }[]>('id')
      .first();
    const difference = charged.minus(amount);

    await this.db()('drc_pos_settlements')
      .withSchema(APP)
      .insert({
        order_id: order.id,
        pos_order_id: order.pos_order_id,
        pos_payment_id: payment?.id ?? null,
        kind: online ? 'online' : 'cod',
        method,
        charged_amount: charged.toFixed(4),
        posted_amount: amount.toFixed(4),
        difference: difference.toFixed(4),
        status: 'posted',
        attempts: (existing?.attempts ?? 0) + 1,
        error: null,
        posted_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict('order_id')
      .merge();

    return { state: 'posted', settlement: await this.settlementOf(orderId) };
  }

  /* job: online-paid orders that reached the POS but are not posted yet */
  async settleDue(limit = 10): Promise<number> {
    const due = await this.db().raw<{ rows: { id: string }[] }>(
      `SELECT o.id
         FROM ${APP}.drc_orders o
         LEFT JOIN ${APP}.drc_pos_settlements s ON s.order_id = o.id
        WHERE o.status = 'placed' AND o.pos_order_id IS NOT NULL
          AND ((o.payment_method = 'online' AND o.payment_status = 'paid')
            OR (o.payment_method = 'cod' AND o.payment_status = 'cod_collected'))
          AND (s.id IS NULL OR (s.status = 'failed' AND s.attempts < ?))
          AND o.created_at > now() - interval '3 days'
        ORDER BY o.created_at
        LIMIT ?`,
      [MAX_ATTEMPTS, limit],
    );
    let posted = 0;

    for (const row of due.rows) {
      try {
        const result = await this.settle(row.id);

        if (result.state === 'posted') posted += 1;
      } catch (error) {
        this.logger.warn(
          `Settlement of order ${row.id} failed: ${errorMessage(error)}`,
        );
      }
    }

    return posted;
  }

  async list(status?: 'posted' | 'failed'): Promise<SettlementRow[]> {
    const query = this.db()('drc_pos_settlements')
      .withSchema(APP)
      .orderBy('updated_at', 'desc')
      .limit(200);

    if (status) void query.where({ status });

    return query.select<SettlementRow[]>('*');
  }

  /* ----------------------------- helpers ---------------------------- */

  private remainingOf(error: unknown): Decimal | null {
    if (!(error instanceof HttpException)) return null;

    const body = error.getResponse();

    if (
      typeof body === 'object' &&
      'remaining' in body &&
      typeof body.remaining === 'string'
    ) {
      try {
        return new Decimal(body.remaining);
      } catch {
        return null;
      }
    }

    return null;
  }

  private async fail(
    order: OrderForPayment,
    kind: 'online' | 'cod',
    message: string,
    existing: SettlementRow | null,
  ): Promise<SettleResult> {
    await this.db()('drc_pos_settlements')
      .withSchema(APP)
      .insert({
        order_id: order.id,
        pos_order_id: order.pos_order_id,
        kind,
        method: kind === 'online' ? 'card' : 'cash',
        charged_amount: new Decimal(order.total).toFixed(4),
        status: 'failed',
        attempts: (existing?.attempts ?? 0) + 1,
        error: message,
        updated_at: new Date(),
      })
      .onConflict('order_id')
      .merge();

    return { state: 'failed', settlement: await this.settlementOf(order.id) };
  }

  private async settlementOf(orderId: string): Promise<SettlementRow | null> {
    return (
      (await this.db()('drc_pos_settlements')
        .withSchema(APP)
        .where({ order_id: orderId })
        .select<SettlementRow[]>('*')
        .first()) ?? null
    );
  }

  private async order(orderId: string): Promise<OrderForPayment> {
    const row = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderForPayment[]>(
        'id',
        'order_no',
        'branch_id',
        'customer_id',
        'pos_order_id',
        'payment_method',
        'payment_status',
        'status',
        'total',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The online order was not found.',
      });
    }

    return row;
  }
}

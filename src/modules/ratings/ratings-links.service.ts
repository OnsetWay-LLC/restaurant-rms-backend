import { randomBytes } from 'node:crypto';

import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { OrderRow } from '../pos/orders/orders.types';

import type { RatingDispatcher } from './ratings-dispatch.provider';
import { RatingSettingsService } from './ratings-settings.service';
import {
  APP,
  COMMENT_MAX,
  RATEABLE_ORDER_STATUSES,
  RTG_DISPATCHER,
  TOKEN_SHAPE,
  isUniqueViolation,
  rtgError,
} from './ratings.constants';
import type { LinkView, RatingForm, TokenRow } from './ratings.types';

const DAY_MS = 24 * 60 * 60 * 1000;

function publicBase(): string {
  return (
    process.env.RTG_PUBLIC_BASE_URL ??
    process.env.QR_PUBLIC_BASE_URL ??
    ''
  ).replace(/\/+$/, '');
}

/*
 * FR-RTG-001: ONE rating link (and QR payload) per finished order. Created on
 * demand (receipt, QR session, DRC order) and by a job for every paid order, so
 * the link always exists when the receipt is printed. 422 ORDER_NOT_CLOSED for
 * an order that is not finished.
 */
@Injectable()
export class RatingLinksService {
  private readonly logger = new Logger(RatingLinksService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: RatingSettingsService,
    @Inject(RTG_DISPATCHER) private readonly dispatcher: RatingDispatcher,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- create / read ---------- */

  async ensureForOrder(orderId: string, renew = false): Promise<LinkView> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderRow[]>('*')
      .first();

    if (!order) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'POS_ORDER_NOT_FOUND',
        'Order was not found.',
      );
    }

    if (!RATEABLE_ORDER_STATUSES.includes(order.status)) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ORDER_NOT_CLOSED',
        'A rating link exists only for a finished (paid or closed) order.',
      );
    }

    const settings = await this.settings.get(order.branch_id);

    if (!settings.enabled) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'RATING_DISABLED',
        'Ratings are switched off for this branch.',
      );
    }

    let row = await this.tokenOfOrder(orderId);

    if (!row) {
      row = await this.create(
        order,
        settings.token_valid_days,
        settings.dispatch_enabled,
      );
    } else if (renew && row.expires_at.getTime() < Date.now() && !row.used_at) {
      const updated = await this.db()('rtg_tokens')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          expires_at: new Date(Date.now() + settings.token_valid_days * DAY_MS),
        })
        .returning<TokenRow[]>('*');

      row = updated[0] ?? row;
    }

    return this.view(row);
  }

  async linkForOrder(orderId: string): Promise<LinkView | null> {
    const row = await this.tokenOfOrder(orderId);

    return row ? this.view(row) : null;
  }

  private tokenOfOrder(orderId: string): Promise<TokenRow | undefined> {
    return this.db()('rtg_tokens')
      .withSchema(APP)
      .where({ order_id: orderId })
      .select<TokenRow[]>('*')
      .first();
  }

  private async create(
    order: OrderRow,
    validDays: number,
    dispatchEnabled: boolean,
  ): Promise<TokenRow> {
    const token = randomBytes(24).toString('base64url');
    const canDispatch =
      dispatchEnabled && (await this.customerPhone(order)) !== null;

    try {
      const rows = await this.db()('rtg_tokens')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          branch_id: order.branch_id,
          token,
          qr_payload_url: `${publicBase()}/rate/${token}`,
          expires_at: new Date(Date.now() + validDays * DAY_MS),
          delivery_channel: canDispatch ? 'sms' : null,
          dispatch_status: canDispatch ? 'pending' : 'none',
        })
        .returning<TokenRow[]>('*');

      return rows[0];
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await this.tokenOfOrder(order.id);

        if (again) return again;
      }

      throw error;
    }
  }

  private view(row: TokenRow): LinkView {
    return {
      order_id: row.order_id,
      token: row.token,
      url: row.qr_payload_url,
      qr_payload_url: row.qr_payload_url,
      expires_at: row.expires_at,
      expired: row.expires_at.getTime() < Date.now(),
      used: row.used_at !== null,
      dispatch_status: row.dispatch_status,
    };
  }

  /* ---------- public: resolve a token ---------- */

  async resolve(token: string, markOpened = false): Promise<TokenRow> {
    if (!TOKEN_SHAPE.test(token)) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'RATING_LINK_NOT_FOUND',
        'This rating link is not valid.',
      );
    }

    const row = await this.db()('rtg_tokens')
      .withSchema(APP)
      .where({ token })
      .select<TokenRow[]>('*')
      .first();

    if (!row) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'RATING_LINK_NOT_FOUND',
        'This rating link is not valid.',
      );
    }

    const existing = await this.db()('rtg_ratings')
      .withSchema(APP)
      .where({ order_id: row.order_id })
      .select<{ id: string }[]>('id')
      .first();

    if (existing) {
      throw rtgError(
        HttpStatus.CONFLICT,
        'RATING_ALREADY_EXISTS',
        'This invoice has already been rated. Thank you.',
      );
    }

    if (row.expires_at.getTime() < Date.now()) {
      throw rtgError(
        HttpStatus.GONE,
        'RATING_LINK_EXPIRED',
        'This rating link has expired.',
      );
    }

    if (markOpened) {
      await this.db()('rtg_tokens')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          opened_count: this.db().raw('opened_count + 1'),
          first_opened_at: row.first_opened_at ?? new Date(),
        });
    }

    return row;
  }

  /* the form the customer sees: items of the order, waiter axis only when a waiter served it */
  async formFor(token: string): Promise<RatingForm> {
    const row = await this.resolve(token, true);
    const order = await this.db()('pos_orders as o')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'o.branch_id')
      .where('o.id', row.order_id)
      .select<
        {
          daily_no: number;
          business_date: string;
          order_type: string;
          branch_name: string;
          responsible_user_id: string | null;
        }[]
      >(
        'o.daily_no',
        'o.business_date',
        'o.order_type',
        'b.name as branch_name',
        'o.responsible_user_id',
      )
      .first();
    const items = await this.db()('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: row.order_id, status: 'active' })
      .groupBy('item_id')
      .select<{ item_id: string; name: string; quantity: string }[]>(
        'item_id',
        this.db().raw('MIN(name) as name'),
        this.db().raw('SUM(quantity)::text as quantity'),
      );

    return {
      order_id: row.order_id,
      order_no: order?.daily_no ?? 0,
      business_date: order?.business_date ?? '',
      branch_name: order?.branch_name ?? '',
      order_type: order?.order_type ?? '',
      waiter_visible:
        !!order?.responsible_user_id && order.order_type !== 'kiosk',
      items,
      expires_at: row.expires_at,
      comment_max: COMMENT_MAX,
      token: row.token,
    };
  }

  /* ---------- jobs ---------- */

  /* a link for every paid order of the last 2 days that has none (branches with ratings and auto links on) */
  async autoCreate(): Promise<number> {
    const orders = await this.db()('pos_orders as o')
      .withSchema(APP)
      .leftJoin('rtg_tokens as t', 't.order_id', 'o.id')
      .leftJoin('rtg_settings as s', 's.branch_id', 'o.branch_id')
      .whereNull('t.id')
      .whereIn('o.status', ['paid', 'closed'])
      .whereRaw(`o.paid_at > now() - interval '2 days'`)
      .whereRaw('COALESCE(s.enabled, true)')
      .whereRaw('COALESCE(s.auto_link_enabled, true)')
      .orderBy('o.paid_at')
      .limit(100)
      .select<OrderRow[]>('o.*');
    let count = 0;

    for (const order of orders) {
      try {
        const settings = await this.settings.get(order.branch_id);

        await this.create(
          order,
          settings.token_valid_days,
          settings.dispatch_enabled,
        );
        count += 1;
      } catch (error) {
        this.logger.warn(
          `Rating link of order ${order.id} failed: ${String(error)}`,
        );
      }
    }

    return count;
  }

  /* FR-RTG-005: the SMS with the link, only for customers with a recorded consent, after the branch delay */
  async dispatchPending(): Promise<number> {
    const rows = await this.db()('rtg_tokens as t')
      .withSchema(APP)
      .join('rtg_settings as s', 's.branch_id', 't.branch_id')
      .where('t.dispatch_status', 'pending')
      .where('s.dispatch_enabled', true)
      .whereNull('t.used_at')
      .whereRaw(`t.expires_at > now()`)
      .whereRaw(
        `t.created_at <= now() - (s.dispatch_delay_minutes * interval '1 minute')`,
      )
      .orderBy('t.created_at')
      .limit(50)
      .select<TokenRow[]>('t.*');
    let count = 0;

    for (const token of rows) {
      const order = await this.db()('pos_orders')
        .withSchema(APP)
        .where({ id: token.order_id })
        .select<OrderRow[]>('*')
        .first();
      const phone = order ? await this.customerPhone(order) : null;

      if (!phone) {
        await this.markDispatch(token.id, 'skipped');
        continue;
      }

      const result = await this.dispatcher.send({
        channel: 'sms',
        to: phone,
        text: `شكراً لزيارتكم. قيّموا تجربتكم من هنا: ${token.qr_payload_url}`,
        reference: token.id,
      });

      await this.markDispatch(token.id, result.ok ? 'sent' : 'failed');
      count += result.ok ? 1 : 0;
    }

    return count;
  }

  private async markDispatch(id: string, status: string): Promise<void> {
    await this.db()('rtg_tokens')
      .withSchema(APP)
      .where({ id })
      .update({ dispatch_status: status, dispatched_at: new Date() });
  }

  /* the customer's phone only when a marketing / contact consent is on file */
  private async customerPhone(order: OrderRow): Promise<string | null> {
    if (!order.customer_id) return null;

    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: order.customer_id })
      .whereNull('anonymized_at')
      .whereNotNull('consent_recorded_at')
      .select<{ phone: string }[]>('phone')
      .first();

    return customer?.phone ?? null;
  }

  /* used by the submit service to mark the link as used inside its transaction */
  async markUsed(trx: Knex.Transaction, tokenId: string): Promise<void> {
    await trx('rtg_tokens')
      .withSchema(APP)
      .where({ id: tokenId })
      .update({ used_at: new Date() });
  }
}

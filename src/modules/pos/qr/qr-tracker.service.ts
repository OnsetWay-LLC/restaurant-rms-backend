import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { CustomersService } from '../../crm/customers/customers.service';

import type { TrackerNotifyDto, TrackerPushDto } from './dto/qr-public.dto';
import { QrBillFiguresService } from './qr-bill-figures.service';
import { QrIdentityService } from './qr-identity.service';
import { QrNotifyService } from './qr-notify.service';
import type { NotificationProvider, WebPushProvider } from './qr-providers';
import {
  APP,
  QR_NOTIFICATION_PROVIDER,
  QR_WEB_PUSH_PROVIDER,
  errorMessage,
  isUnique,
  maskPhone,
  newToken,
} from './qr.constants';
import type { PushSubscriptionRow, TrackerRow } from './qr.types';

const TRACKER_TTL_MS = 24 * 60 * 60 * 1000;
const BOARD_WINDOW_MS = 12 * 60 * 60 * 1000;
const VIBRATE = [200, 100, 200, 100, 400];

export type TrackerStatus =
  'confirmed' | 'in_kitchen' | 'ready' | 'completed' | 'cancelled';

/* F10: the customer sees a coarse status, never the internal order status */
export function trackerStatusOf(orderStatus: string): TrackerStatus {
  switch (orderStatus) {
    case 'in_kitchen':
      return 'in_kitchen';
    case 'ready':
    case 'served':
      return 'ready';
    case 'paid':
    case 'closed':
    case 'refunded':
    case 'merged':
      return 'completed';
    case 'voided':
    case 'cancelled':
      return 'cancelled';
    default:
      return 'confirmed';
  }
}

function publicBase(): string {
  return (process.env.QR_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
}

/* C1 / C5: the item status the customer sees, from the KDS item status */
export type TrackerItemStatus =
  'waiting' | 'cooking' | 'ready' | 'served' | 'cancelled';

export function trackerItemStatusOf(kdsStatus: string): TrackerItemStatus {
  switch (kdsStatus) {
    case 'cooking':
    case 'void_requested':
      return 'cooking';
    case 'ready':
      return 'ready';
    case 'bumped':
      return 'served';
    case 'voided':
      return 'cancelled';
    default:
      return 'waiting';
  }
}

export interface TrackerOrder {
  id: string;
  branch_id: string;
  created_at: Date;
  daily_no: number;
  status: string;
  order_type: string;
  table_id: string | null;
  responsible_user_id: string;
}

/*
 * F6 / F7 / F10 - the takeaway / delivery tracker. The public page returns
 * ONLY the order number and a coarse status. Ready notification layers:
 * (1) Web Push, (2) SMS / WhatsApp (transactional), (3) the status page
 * (polling / SSE with a vibrate flag).
 */
@Injectable()
export class QrTrackerService {
  private readonly logger = new Logger(QrTrackerService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly customers: CustomersService,
    private readonly notify: QrNotifyService,
    private readonly identity: QrIdentityService,
    @Inject(QR_WEB_PUSH_PROVIDER) private readonly webPush: WebPushProvider,
    @Inject(QR_NOTIFICATION_PROVIDER)
    private readonly messages: NotificationProvider,
    private readonly figures: QrBillFiguresService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async order(orderId: string): Promise<TrackerOrder> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<TrackerOrder[]>(
        'id',
        'branch_id',
        'created_at',
        'daily_no',
        'status',
        'order_type',
        'table_id',
        'responsible_user_id',
      )
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    return order;
  }

  /* ---------- create ---------- */

  async ensureForOrder(orderId: string): Promise<TrackerRow> {
    const order = await this.order(orderId);
    const load = () =>
      this.db()('qr_order_trackers')
        .withSchema(APP)
        .where({ order_id: order.id })
        .select<TrackerRow[]>('*')
        .first();
    const existing = await load();

    if (existing) return existing;

    try {
      const [row] = await this.db()('qr_order_trackers')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          branch_id: order.branch_id,
          token: newToken(16),
          expires_at: new Date(Date.now() + TRACKER_TTL_MS),
        })
        .returning<TrackerRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        const raced = await load();

        if (raced) return raced;
      }

      throw error;
    }
  }

  private describe(tracker: TrackerRow) {
    const base = publicBase();

    return {
      order_id: tracker.order_id,
      tracker_token: tracker.token,
      path: `/o/${tracker.token}`,
      url: base ? `${base}/o/${tracker.token}` : null,
      api_path: `/api/v1/public/qr/o/${tracker.token}`,
      expires_at: tracker.expires_at,
    };
  }

  /* staff: the token to print as a QR on the receipt */
  async forStaff(orderId: string, scope: DataScope) {
    const order = await this.order(orderId);

    assertBranchInScope(scope, order.branch_id);

    return this.describe(await this.ensureForOrder(orderId));
  }

  /* ---------- public status ---------- */

  private async byToken(token: string): Promise<TrackerRow> {
    const row = await this.db()('qr_order_trackers')
      .withSchema(APP)
      .where({ token })
      .where('expires_at', '>', new Date())
      .select<TrackerRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'QR_TRACKER_NOT_FOUND',
        message: 'This link is not valid or has expired.',
      });
    }

    return row;
  }

  /*
   * C5: what is on the order, with the kitchen state of each item. From the
   * KDS items when the kitchen has them; before that, the order lines as
   * "waiting" (or the order's own end state). Names only: no ids, no prices.
   */
  private async trackerItems(
    order: TrackerOrder,
    status: TrackerStatus,
  ): Promise<{ name: string; quantity: number; status: TrackerItemStatus }[]> {
    const qty = (value: unknown) => Math.max(1, Math.round(Number(value)) || 1);
    const kds = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .where('t.order_id', order.id)
      .orderBy('i.created_at', 'asc')
      .select<{ name: string; quantity: string; status: string }[]>(
        'i.name',
        'i.quantity',
        'i.status',
      );

    if (kds.length > 0) {
      return kds.map((r) => ({
        name: r.name,
        quantity: qty(r.quantity),
        status: trackerItemStatusOf(r.status),
      }));
    }

    const lines = await this.db()('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'active' })
      .orderBy('line_no', 'asc')
      .select<{ name: string; quantity: string }[]>('name', 'quantity');
    const lineStatus: TrackerItemStatus =
      status === 'ready'
        ? 'ready'
        : status === 'completed'
          ? 'served'
          : status === 'cancelled'
            ? 'cancelled'
            : 'waiting';

    return lines.map((l) => ({
      name: l.name,
      quantity: qty(l.quantity),
      status: lineStatus,
    }));
  }

  /*
   * C4: the order status can lag behind the kitchen, so for an order that is
   * not finished the KDS items decide: every item ready / bumped -> ready,
   * anything still queued or cooking -> in_kitchen. Voided items count for
   * nothing. completed / cancelled always come from the order itself.
   */
  private async kitchenStatus(
    order: TrackerOrder,
    base: TrackerStatus,
  ): Promise<TrackerStatus> {
    if (base === 'completed' || base === 'cancelled') return base;

    const rows = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .where('t.order_id', order.id)
      .whereNot('i.status', 'voided')
      .select<{ status: string }[]>('i.status');

    if (rows.length === 0) return base;

    return rows.every((r) => r.status === 'ready' || r.status === 'bumped')
      ? 'ready'
      : 'in_kitchen';
  }

  async publicStatus(token: string) {
    const tracker = await this.byToken(token);
    const order = await this.order(tracker.order_id);
    const status = await this.kitchenStatus(
      order,
      trackerStatusOf(order.status),
    );
    const final = status === 'completed' || status === 'cancelled';
    const [items, identity, branch] = await Promise.all([
      this.trackerItems(order, status),
      this.identity.get(),
      this.db()('branches')
        .withSchema(APP)
        .where({ id: order.branch_id })
        .select<{ code: string }[]>('code')
        .first(),
    ]);
    const dineIn = order.order_type === 'dine_in';
    /* T7: the same figures the guest saw at the kiosk / will see on the bill */
    const figures = await this.figures.forOrder(order.id).catch(() => null);

    /* C4: vibrate once per "ready"; a recall (not ready any more) re-arms it */
    let vibrate = false;

    if (status === 'ready') {
      vibrate =
        (await this.db()('qr_order_trackers')
          .withSchema(APP)
          .where({ id: tracker.id })
          .whereNull('vibrated_at')
          .update({ vibrated_at: new Date() })) > 0;
    } else if (status !== 'completed') {
      await this.db()('qr_order_trackers')
        .withSchema(APP)
        .where({ id: tracker.id })
        .whereNotNull('vibrated_at')
        .update({ vibrated_at: null });
    }

    return {
      order_no: String(order.daily_no),
      status,
      ready_at: tracker.ready_at,
      vibrate,
      poll_after_seconds: final ? 15 : 4,
      items,
      order_type: dineIn ? 'dine_in' : 'takeaway',
      /* a hall order without a table is carried to the guest; the rest is collected */
      pickup: dineIn ? 'table' : 'counter',
      created_at: order.created_at,
      currency_code: figures?.currency_code ?? null,
      subtotal: figures?.subtotal ?? null,
      discount_total: figures?.discount_total ?? null,
      service_charge: figures?.service_charge ?? null,
      sales_tax: figures?.sales_tax ?? null,
      special_tax: figures?.special_tax ?? null,
      tip_total: figures?.tip_total ?? null,
      price_includes_tax: figures?.price_includes_tax ?? null,
      tax_breakdown: figures?.tax_breakdown ?? [],
      total: figures?.total ?? null,
      /* C6: the PUBLISHED identity only, never staff names */
      branding: identity.branding,
      restaurant_name: identity.restaurant_name,
      branch_code: branch?.code ?? null,
    };
  }

  /* F8: ready / preparing numbers for the hall screen */
  async board(branchId: string) {
    const rows = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .where((b) => {
        void b.where('order_type', '<>', 'dine_in').orWhereNull('table_id');
      })
      .whereIn('status', ['confirmed', 'in_kitchen', 'ready'])
      .where('created_at', '>', new Date(Date.now() - BOARD_WINDOW_MS))
      .orderBy('daily_no', 'asc')
      .limit(300)
      .select<{ daily_no: number; status: string }[]>('daily_no', 'status');

    return {
      branch_id: branchId,
      ready: rows
        .filter((r) => r.status === 'ready')
        .map((r) => String(r.daily_no)),
      preparing: rows
        .filter((r) => r.status !== 'ready')
        .map((r) => String(r.daily_no)),
      generated_at: new Date().toISOString(),
    };
  }

  /* ---------- customer opt-ins ---------- */

  private async assertNotReady(tracker: TrackerRow): Promise<void> {
    const order = await this.order(tracker.order_id);

    if (
      tracker.ready_notified_at ||
      trackerStatusOf(order.status) === 'ready'
    ) {
      throw new ConflictException({
        code: 'QR_ORDER_ALREADY_READY',
        message: 'The order is already ready.',
      });
    }
  }

  /* transactional message about THIS order only: no marketing consent involved */
  async setNotify(token: string, dto: TrackerNotifyDto) {
    const tracker = await this.byToken(token);

    await this.assertNotReady(tracker);

    const phone = await this.customers.parsePhone(dto.phone);

    await this.db()('qr_order_trackers')
      .withSchema(APP)
      .where({ id: tracker.id })
      .update({ notify_channel: dto.channel, customer_phone: phone });

    return { channel: dto.channel, phone: maskPhone(phone) };
  }

  async subscribePush(token: string, dto: TrackerPushDto) {
    const tracker = await this.byToken(token);

    await this.db()('qr_push_subscriptions')
      .withSchema(APP)
      .insert({
        tracker_id: tracker.id,
        endpoint: dto.endpoint,
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
      })
      .onConflict(['tracker_id', 'endpoint'])
      .merge({
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
        is_active: true,
        failure_count: 0,
      });

    return { subscribed: true, push_enabled: this.webPush.enabled };
  }

  pushConfig() {
    return {
      enabled: this.webPush.enabled,
      public_key: this.webPush.publicKey(),
    };
  }

  /* ---------- hooks (never throw) ---------- */

  /* order confirmed: takeaway / delivery / kiosk / drive-thru / qr orders get their tracker */
  async onOrderConfirmed(orderId: string): Promise<void> {
    try {
      const order = await this.order(orderId);

      /* Q1: a dine-in order with no table (kiosk "eat here") is picked up like takeaway */
      if (order.order_type !== 'dine_in' || !order.table_id) {
        await this.ensureForOrder(orderId);
      }
    } catch (error) {
      this.logger.error(`onOrderConfirmed failed: ${errorMessage(error)}`);
    }
  }

  /* the order became "ready": tell the waiter (dine-in) or the customer (tracker) */
  async onOrderReady(orderId: string): Promise<void> {
    try {
      const order = await this.order(orderId);

      if (order.order_type === 'dine_in' && order.table_id) {
        const table = await this.db()('tbl_tables')
          .withSchema(APP)
          .where({ id: order.table_id })
          .select<{ code: string }[]>('code')
          .first();

        await this.notify.push({
          branchId: order.branch_id,
          kind: 'order_ready',
          title: `Table ${table?.code ?? ''}: order is ready`,
          targetRole: 'waiter',
          targetUserId: order.responsible_user_id,
          tableId: order.table_id,
          orderId: order.id,
        });
      }

      await this.notifyCustomer(order);
    } catch (error) {
      this.logger.error(`onOrderReady failed: ${errorMessage(error)}`);
    }
  }

  /* staff fallback when the hook was missed: send the ready message again */
  async resendReady(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const order = await this.order(orderId);

    assertBranchInScope(scope, order.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.serve',
        order.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot use QR in this branch.',
      });
    }

    await this.db()('qr_order_trackers')
      .withSchema(APP)
      .where({ order_id: orderId })
      .update({ ready_notified_at: null });
    await this.notifyCustomer(order);

    return { order_id: orderId, resent: true };
  }

  private async notifyCustomer(order: TrackerOrder): Promise<void> {
    /* claim the notification once: a second "ready" for the same order sends nothing */
    const [tracker] = await this.db()('qr_order_trackers')
      .withSchema(APP)
      .where({ order_id: order.id })
      .whereNull('ready_notified_at')
      .update({ ready_at: new Date(), ready_notified_at: new Date() })
      .returning<TrackerRow[]>('*');

    if (!tracker) return;

    const base = publicBase();
    const link = base ? `${base}/o/${tracker.token}` : '';
    const text = `طلبك رقم ${order.daily_no} جاهز / Your order #${order.daily_no} is ready.${link ? ` ${link}` : ''}`;

    /* layer 1: Web Push */
    if (this.webPush.enabled) {
      const subs = await this.db()('qr_push_subscriptions')
        .withSchema(APP)
        .where({ tracker_id: tracker.id, is_active: true })
        .select<PushSubscriptionRow[]>('*');

      for (const sub of subs) {
        const result = await this.webPush.send(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
          {
            title: `#${order.daily_no}`,
            body: 'Your order is ready.',
            url: link,
            vibrate: VIBRATE,
          },
        );

        await this.db()('qr_push_subscriptions')
          .withSchema(APP)
          .where({ id: sub.id })
          .update(
            result.ok
              ? { last_sent_at: new Date(), failure_count: 0 }
              : {
                  failure_count: sub.failure_count + 1,
                  is_active: !result.gone && sub.failure_count + 1 < 5,
                },
          );
        await this.notify.push({
          branchId: order.branch_id,
          kind: 'customer_ready',
          title: `Push for order #${order.daily_no}`,
          targetRole: 'manager',
          orderId: order.id,
          channel: 'push',
          deliveryStatus: result.ok ? 'sent' : 'failed',
        });
      }
    }

    /* layer 2: SMS / WhatsApp, then the phone number is dropped */
    if (tracker.notify_channel !== 'none' && tracker.customer_phone) {
      const channel =
        tracker.notify_channel === 'whatsapp' ? 'whatsapp' : 'sms';
      const result = await this.messages.sendTransactional({
        channel,
        to: tracker.customer_phone,
        text,
        reference: tracker.id,
      });

      await this.notify.push({
        branchId: order.branch_id,
        kind: 'customer_ready',
        title: `${channel.toUpperCase()} to ${maskPhone(tracker.customer_phone)} for order #${order.daily_no}`,
        targetRole: 'manager',
        orderId: order.id,
        channel,
        deliveryStatus: result.ok ? 'sent' : 'failed',
      });
      await this.db()('qr_order_trackers')
        .withSchema(APP)
        .where({ id: tracker.id })
        .update({ customer_phone: null, phone_purged_at: new Date() });
    }

    /* layer 3 is the status page itself: it now answers "ready" with vibrate = true */
  }
}

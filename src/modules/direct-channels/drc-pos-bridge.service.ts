import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { AuthorizationContextService } from '../../auth/authorization/authorization-context.service';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { OrderKitchenService } from '../pos/orders/order-kitchen.service';
import { OrdersService } from '../pos/orders/orders.service';

import { DrcSettingsService } from './drc-settings.service';
import { APP, POS_TYPE_OF, errorCode, errorMessage } from './drc.constants';
import type { CustomerOrderType } from './drc.constants';

function txt(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}

interface OrderToPush {
  id: string;
  order_no: string;
  branch_id: string;
  customer_id: string | null;
  channel: string;
  order_type: CustomerOrderType;
  guest_name: string | null;
  guest_phone: string | null;
  scheduled_for: Date | null;
  delivery_address: Record<string, unknown> | null;
  notes: string | null;
  pos_order_id: string | null;
}

interface LineToPush {
  item_id: string;
  quantity: string;
  modifiers: { group_id: string; option_id: string }[];
  notes: string | null;
}

export interface PushResult {
  ok: boolean;
  pos_order_id: string | null;
  error: string | null;
}

/*
 * The hand-over of an online order to the POS (FR-DRC-001: "checkout creates a
 * POS order with channel web/app"). It runs as the branch's configured service
 * employee on the configured terminal, exactly like QR direct mode: the normal
 * OrdersService validates every line (price, availability, modifiers).
 * A failure never loses the customer's order: it stays in drc_orders with the
 * error and the job / "push" endpoint retries it.
 */
@Injectable()
export class DrcPosBridgeService {
  private readonly logger = new Logger(DrcPosBridgeService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
    private readonly authContext: AuthorizationContextService,
    private readonly orders: OrdersService,
    private readonly kitchen: OrderKitchenService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async push(orderId: string): Promise<PushResult> {
    /* claim: one pusher at a time per order */
    const claimed = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: orderId, status: 'placed' })
      .whereNull('pos_order_id')
      .andWhere((b) => {
        void b
          .whereNull('pos_claimed_at')
          .orWhere('pos_claimed_at', '<', new Date(Date.now() - 2 * 60_000));
      })
      .update({ pos_claimed_at: new Date() })
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) {
      const current = await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .select<{ pos_order_id: string | null }[]>('pos_order_id')
        .first();

      return {
        ok: Boolean(current?.pos_order_id),
        pos_order_id: current?.pos_order_id ?? null,
        error: current?.pos_order_id ? null : 'ORDER_BUSY_OR_NOT_PUSHABLE',
      };
    }

    try {
      const posId = await this.createInPos(orderId);

      await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .update({
          pos_order_id: posId,
          pos_error: null,
          pos_claimed_at: null,
          updated_at: new Date(),
        });

      return { ok: true, pos_order_id: posId, error: null };
    } catch (error) {
      const text = `${errorCode(error)}: ${errorMessage(error)}`.slice(0, 300);

      this.logger.warn(`Order ${orderId} not handed to the POS: ${text}`);

      await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .update({
          pos_error: text,
          pos_attempts: this.db().raw('pos_attempts + 1'),
          pos_claimed_at: null,
          updated_at: new Date(),
        });

      return { ok: false, pos_order_id: null, error: text };
    }
  }

  private async createInPos(orderId: string): Promise<string> {
    const order = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderToPush[]>(
        'id',
        'order_no',
        'branch_id',
        'customer_id',
        'channel',
        'order_type',
        'guest_name',
        'guest_phone',
        'scheduled_for',
        'delivery_address',
        'notes',
        'pos_order_id',
      )
      .first();

    if (!order) throw new Error('order not found');

    if (order.pos_order_id) return order.pos_order_id;

    const settings = await this.settings.get(order.branch_id);

    if (!settings.pos_terminal_id || !settings.pos_user_id) {
      throw Object.assign(
        new Error(
          'The branch has no POS terminal / service employee for online orders.',
        ),
        {
          getResponse: () => ({ code: 'DRC_POS_NOT_CONFIGURED' }),
        },
      );
    }

    const authorization = await this.authContext.getContext(
      settings.pos_user_id,
    );
    /* the POS services read only claims.sub and authorization from the user context */
    const user = {
      claims: { sub: settings.pos_user_id },
      authorization,
    } as unknown as AuthenticatedUserContext;
    const scope: DataScope = {
      all_branches: authorization.has_tenant_scope,
      branch_ids: authorization.allowed_branches,
      excluded_branch_ids: [],
    };
    const lines = await this.db()('drc_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .orderBy('line_no', 'asc')
      .select<LineToPush[]>('item_id', 'quantity', 'modifiers', 'notes');
    const address = order.delivery_address;
    const who = order.customer_id
      ? ''
      : ` ${order.guest_name ?? ''} ${order.guest_phone ?? ''}`;
    const where =
      order.order_type === 'delivery' && address
        ? ` | ${txt(address.line1)} ${txt(address.building)} (${txt(address.latitude)},${txt(address.longitude)})`
        : '';
    const when = order.scheduled_for
      ? ` | scheduled ${order.scheduled_for.toISOString()}`
      : '';
    const notes =
      `ONLINE ${order.channel.toUpperCase()} ${order.order_no}${who}${where}${when}${order.notes ? ` | ${order.notes}` : ''}`.slice(
        0,
        500,
      );

    const created = (await this.orders.create(
      {
        terminal_id: settings.pos_terminal_id,
        order_type: POS_TYPE_OF[order.order_type] as 'delivery',
        customer_id: order.customer_id ?? undefined,
        notes,
        client_generated_id: order.order_no,
      },
      user,
      scope,
    )) as { id: string };

    try {
      for (const line of lines) {
        await this.orders.addLine(
          created.id,
          {
            item_id: line.item_id,
            quantity: Number(line.quantity),
            modifiers: line.modifiers,
          },
          user,
          scope,
        );
      }

      await this.orders.confirm(created.id, user, scope);

      if (settings.auto_send_to_kitchen && !order.scheduled_for) {
        await this.kitchen.send(created.id, {}, user, scope);
      }
    } catch (error) {
      /* do not leave a half-built POS order behind: cancel it, the retry builds a new one */
      try {
        await this.orders.cancel(
          created.id,
          { reason: `online order ${order.order_no} could not be completed` },
          user,
          scope,
        );
      } catch (cancelError) {
        this.logger.error(
          `Could not cancel POS order ${created.id}: ${errorMessage(cancelError)}`,
        );
      }

      throw error;
    }

    await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: created.id })
      .update({ source_channel: order.channel });

    return created.id;
  }

  /* cancels a still-untouched POS order for a customer cancel; throws when the kitchen already has it */
  async cancelInPos(
    posOrderId: string,
    branchId: string,
    reason: string,
  ): Promise<void> {
    const settings = await this.settings.get(branchId);

    if (!settings.pos_user_id) return;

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

    await this.orders.cancel(
      posOrderId,
      { reason: reason.slice(0, 300) },
      user,
      scope,
    );
  }

  /* orders that still wait for the POS (job): due scheduled ones and failed ones */
  async pushDue(limit = 10): Promise<number> {
    const due = await this.db()('drc_orders as o')
      .withSchema(APP)
      .leftJoin('drc_branch_settings as s', 's.branch_id', 'o.branch_id')
      .where('o.status', 'placed')
      .whereNull('o.pos_order_id')
      .where('o.pos_attempts', '<', 30)
      .where((b) => {
        void b
          .whereNull('o.scheduled_for')
          .orWhereRaw(
            'o.scheduled_for <= now() + make_interval(mins => COALESCE(s.min_prep_minutes, 30))',
          );
      })
      .orderBy('o.created_at', 'asc')
      .limit(limit)
      .select<{ id: string }[]>('o.id');
    let done = 0;

    for (const row of due) {
      const result = await this.push(row.id);

      if (result.ok) done += 1;
    }

    return done;
  }
}

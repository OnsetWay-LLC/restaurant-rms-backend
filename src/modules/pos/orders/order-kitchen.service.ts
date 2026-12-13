import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { PosAuthService } from '../auth/pos-auth.service';
import { TerminalsService } from '../terminals/terminals.service';

import type { SendToKitchenDto, VoidLineDto } from './dto/kitchen.dto';
import { KitchenService } from './kitchen.service';
import { OrderEventsService } from './order-events.service';
import { writeTicketSnapshot } from './kitchen-archive.service';
import { assertStillUndoable, eventPayload } from './order-undo';
import { OrdersService } from './orders.service';
import type {
  OrderLineModifierRow,
  OrderLineRow,
  OrderRow,
} from './orders.types';
import { PostSendHooksService } from './post-send-hooks.service';
import { PosQrNotifyService } from './pos-qr-notify.service';
import { PosStockService } from './pos-stock.service';

const APP = 'app';

/*
 * Sending to the kitchen takes the stock; voiding a sent line is an official,
 * approved act (B7/B8). "Not prepared" returns the stock, anything else
 * keeps it issued (the food was made).
 */
@Injectable()
export class OrderKitchenService {
  constructor(
    private readonly orders: OrdersService,
    private readonly kitchen: KitchenService,
    private readonly stock: PosStockService,
    private readonly events: OrderEventsService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly authorization: AuthorizationContextService,
    private readonly qr: PosQrNotifyService,
    private readonly hooks: PostSendHooksService,
  ) {}

  /*
   * P1: the stock-deduction core of "send to kitchen", callable inside an
   * open order transaction (payment uses it so a paid order never keeps
   * pending lines). Throws 409 INSUFFICIENT_STOCK etc. exactly like send.
   */
  async sendPendingInTrx(
    trx: Knex.Transaction,
    order: OrderRow,
    dto: SendToKitchenDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    info: { batch: number; lines: number; without_recipe: string[] },
    includeHeld = false,
  ): Promise<void> {
    const pending = await trx('pos_order_lines')
      .withSchema(APP)
      .where({
        order_id: order.id,
        status: 'active',
        kitchen_status: 'pending',
      })
      .modify((q) => {
        if (dto.line_ids?.length) void q.whereIn('id', dto.line_ids);
        /* FR-POS-057: held lines wait for their fire; an explicit line or course fires them */
        else if (dto.course === undefined && !includeHeld)
          void q.where('held', false);

        /* FR-POS-056: fire one course only */
        if (dto.course !== undefined) void q.where('course', dto.course);
      })
      .orderBy('line_no')
      .forUpdate()
      .select<OrderLineRow[]>('*');

    if (pending.length === 0) {
      throw new UnprocessableEntityException({
        code: 'POS_NOTHING_TO_SEND',
        message: 'There are no new items to send.',
      });
    }

    const last = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .max<{ max: number | null }>('send_batch as max')
      .first();
    const batch = (last?.max ?? 0) + 1;
    const sent: { line_no: number; station_id: string | null }[] = [];

    for (const line of pending) {
      await this.orders.assertNotOnHold(line.item_id, order.branch_id);

      const stationId = await this.kitchen.resolveStation(
        trx,
        order.branch_id,
        line.item_id,
      );
      const result = await this.stock.consume(
        trx,
        order,
        line,
        new Decimal(line.quantity),
        user,
        scope,
      );

      if (!result.has_recipe) info.without_recipe.push(line.name);

      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({
          kitchen_status: 'sent',
          sent_at: new Date(),
          station_id: stationId,
          send_batch: batch,
          held: false,
          fire_at: null,
          fire_error: null,
          updated_at: new Date(),
        });
      sent.push({ line_no: line.line_no, station_id: stationId });
    }

    if (['draft', 'confirmed', 'ready', 'served'].includes(order.status)) {
      await trx('pos_orders')
        .withSchema(APP)
        .where({ id: order.id })
        .update({ status: 'in_kitchen' });
    }

    info.batch = batch;
    info.lines = sent.length;
    await this.events.append(
      trx,
      order.id,
      'sent_to_kitchen',
      user.claims.sub,
      {
        batch,
        lines: sent,
        without_recipe: info.without_recipe,
      },
    );
  }

  async send(
    orderId: string,
    dto: SendToKitchenDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const info: { batch: number; lines: number; without_recipe: string[] } = {
      batch: 0,
      lines: 0,
      without_recipe: [],
    };

    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        await this.sendPendingInTrx(trx, order, dto, user, scope, info);
      },
      { allowPayments: true },
    );

    /* QR: the order is confirmed / sent (after commit, never throws) */
    await this.qr.confirmed(orderId);

    return { ...detail, send: info };
  }

  private async approver(
    order: OrderRow,
    pin: string,
    userId: string | null,
    scope: DataScope,
    ip: string | null,
  ): Promise<{ id: string; channel: 'pin' | 'remote' }> {
    const terminal = await this.terminals.get(order.terminal_id, scope);
    const approver = await this.posAuth.verifyApprover(
      terminal,
      pin,
      'pos.void.approve',
      userId,
      ip,
    );

    await this.authorization.getContext(approver.id);

    return { id: approver.id, channel: approver.approval_channel };
  }

  /*
   * E10: a meal is voided as a whole - every component line gets the same void
   * (the same reason and approval). A partial quantity on a meal is refused.
   */
  async voidLine(
    orderId: string,
    lineId: string,
    dto: VoidLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const siblings = await this.orders.mealSiblingIds(orderId, lineId);

    if (siblings.length === 0) {
      return this.voidOne(orderId, lineId, dto, user, scope, ip);
    }

    if (dto.quantity !== undefined) {
      throw new UnprocessableEntityException({
        code: 'POS_MEAL_VOID_PARTIAL',
        message: 'A meal is voided as a whole; send no quantity.',
      });
    }

    const result = await this.voidOne(orderId, lineId, dto, user, scope, ip);

    for (const id of siblings) {
      await this.voidOne(orderId, id, dto, user, scope, ip);
    }

    return result;
  }

  private async voidOne(
    orderId: string,
    lineId: string,
    dto: VoidLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const assignments = user.authorization.assignments;

      if (
        !hasPermissionForBranch(assignments, 'pos.void.apply', order.branch_id)
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot void lines in this branch.',
        });
      }

      const line = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId, order_id: order.id })
        .forUpdate()
        .select<OrderLineRow[]>('*')
        .first();

      if (!line || line.status !== 'active') {
        throw new NotFoundException({
          code: 'POS_LINE_NOT_FOUND',
          message: 'The line was not found on this order.',
        });
      }

      if (line.kitchen_status === 'pending') {
        throw new ConflictException({
          code: 'POS_LINE_NOT_SENT',
          message:
            'The line was not sent yet; remove it instead of voiding it.',
        });
      }

      let approvedBy: string;
      let approvalChannel: 'pin' | 'remote' | null = null;

      if (
        hasPermissionForBranch(assignments, 'pos.void.approve', order.branch_id)
      ) {
        approvedBy = user.claims.sub;
      } else if (!dto.approver_pin) {
        throw new ForbiddenException({
          code: 'VOID_APPROVAL_REQUIRED',
          message: 'Voiding a sent item needs a manager PIN.',
        });
      } else {
        const approval = await this.approver(
          order,
          dto.approver_pin,
          dto.approver_user_id ?? null,
          scope,
          ip,
        );

        approvedBy = approval.id;
        approvalChannel = approval.channel;
      }

      const total = new Decimal(line.quantity);
      const voidQty =
        dto.quantity === undefined ? total : new Decimal(dto.quantity);

      if (voidQty.gt(total)) {
        throw new UnprocessableEntityException({
          code: 'POS_VOID_QTY',
          message: 'The quantity is more than the line quantity.',
        });
      }

      const partial = voidQty.lt(total);
      /* FR-POS-054: explicit disposition, else not_prepared returns and the rest is waste */
      const returned =
        dto.disposition === undefined
          ? dto.reason_code === 'not_prepared'
          : dto.disposition === 'returned';
      const now = new Date();
      const voidFields = {
        status: 'voided',
        removed_by: user.claims.sub,
        removed_at: now,
        remove_reason: dto.reason,
        void_reason_code: dto.reason_code,
        void_approved_by: approvedBy,
        void_disposition: returned ? 'returned' : 'waste',
        updated_at: now,
      };
      let stockReturned = 0;
      let voidedLineId = line.id;

      if (!partial) {
        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.id })
          .update(voidFields);

        if (returned) {
          stockReturned = await this.stock.returnStock(
            trx,
            line.id,
            `Void: ${dto.reason}`,
            user,
          );
        } else {
          await this.stock.keepStock(trx, line.id);
        }
      } else {
        const last = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: order.id })
          .max<{ max: number | null }>('line_no as max')
          .first();
        const [voided] = await trx('pos_order_lines')
          .withSchema(APP)
          .insert({
            order_id: order.id,
            line_no: (last?.max ?? 0) + 1,
            item_id: line.item_id,
            name: line.name,
            names: line.names === null ? null : JSON.stringify(line.names),
            sku: line.sku,
            quantity: voidQty.toFixed(4),
            unit_price: line.unit_price,
            modifiers_total: line.modifiers_total,
            price_source: line.price_source,
            tax_group_code: line.tax_group_code,
            kitchen_status: line.kitchen_status,
            station_id: line.station_id,
            course: line.course,
            notes: line.notes,
            sent_at: line.sent_at,
            created_by: line.created_by,
            voided_from_line_id: line.id,
            ...voidFields,
          })
          .returning<OrderLineRow[]>('*');

        voidedLineId = voided.id;

        const mods = await trx('pos_order_line_modifiers')
          .withSchema(APP)
          .where({ line_id: line.id })
          .select<OrderLineModifierRow[]>('*');

        if (mods.length > 0) {
          await trx('pos_order_line_modifiers')
            .withSchema(APP)
            .insert(
              mods.map((m) => ({
                line_id: voided.id,
                group_id: m.group_id,
                option_id: m.option_id,
                group_name: m.group_name,
                name: m.name,
                names: m.names === null ? null : JSON.stringify(m.names),
                price_delta: m.price_delta,
              })),
            );
        }

        const remaining = total.minus(voidQty);

        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.id })
          .update({ quantity: remaining.toFixed(4), updated_at: now });

        if (returned) {
          stockReturned = await this.stock.returnStock(
            trx,
            line.id,
            `Partial void: ${dto.reason}`,
            user,
          );
          await this.stock.consume(
            trx,
            order,
            { ...line, quantity: remaining.toFixed(4) },
            remaining,
            user,
            scope,
          );
        } else {
          await this.stock.keepStock(trx, line.id);
        }
      }

      if (!returned) {
        await this.hooks.recordWaste(
          trx,
          order,
          line,
          voidQty,
          dto.reason_code,
          dto.reason,
          user.claims.sub,
          approvedBy,
        );
      }

      await this.hooks.recordChange(
        trx,
        order,
        line,
        'void',
        `${line.name} x${voidQty.toFixed(3)} cancelled: ${dto.reason}`,
        { quantity: voidQty.toFixed(4), reason_code: dto.reason_code },
        user.claims.sub,
      );
      await writeTicketSnapshot(trx, voidedLineId, 'voided', user.claims.sub);
      await this.events.append(
        trx,
        order.id,
        'line_voided',
        user.claims.sub,
        {
          line_no: line.line_no,
          name: line.name,
          quantity: voidQty.toFixed(4),
          partial,
          reason_code: dto.reason_code,
          approved_by: approvedBy,
          approval_channel: approvalChannel,
          stock_returned: returned,
          disposition: returned ? 'returned' : 'waste',
          stock_movements_reversed: stockReturned,
        },
        { lineId: line.id, reason: dto.reason },
      );
    });
  }

  /*
   * B9: undo the last void (same user, within 10 seconds). The line is
   * active again; stock that the void put back is issued again, stock that
   * the void kept (food made) becomes reversible again.
   */
  async undoVoid(
    orderId: string,
    eventSeq: number,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const event = await assertStillUndoable(
        trx,
        order.id,
        user.claims.sub,
        eventSeq,
      );
      const payload = eventPayload(event);
      const partial = payload.partial === true;
      const returned = payload.stock_returned === true;

      if (event.event_type !== 'line_voided' || !event.line_id) {
        throw new UnprocessableEntityException({
          code: 'POS_UNDO_NOT_ALLOWED',
          message: 'The last operation is not a void.',
        });
      }

      const line = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: event.line_id, order_id: order.id })
        .forUpdate()
        .select<OrderLineRow[]>('*')
        .first();

      if (!line) {
        throw new NotFoundException({
          code: 'POS_LINE_NOT_FOUND',
          message: 'The line was not found on this order.',
        });
      }

      const now = new Date();
      let quantity = new Decimal(line.quantity);

      if (!partial) {
        if (line.status !== 'voided') {
          throw new UnprocessableEntityException({
            code: 'POS_UNDO_NOT_ALLOWED',
            message: 'The line is no longer voided.',
          });
        }

        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.id })
          .update({
            status: 'active',
            removed_by: null,
            removed_at: null,
            remove_reason: null,
            void_reason_code: null,
            void_approved_by: null,
            void_disposition: null,
            updated_at: now,
          });
      } else {
        const child = await trx('pos_order_lines')
          .withSchema(APP)
          .where({
            order_id: order.id,
            voided_from_line_id: line.id,
            status: 'voided',
          })
          .orderBy('line_no', 'desc')
          .forUpdate()
          .select<OrderLineRow[]>('*')
          .first();

        if (!child || line.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'POS_UNDO_NOT_ALLOWED',
            message: 'The voided part of the line was not found.',
          });
        }

        quantity = quantity.plus(child.quantity);
        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.id })
          .update({ quantity: quantity.toFixed(4), updated_at: now });
        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: child.id })
          .update({
            status: 'removed',
            remove_reason: 'undo void',
            updated_at: now,
          });
      }

      if (returned) {
        if (partial) {
          await this.stock.returnStock(trx, line.id, 'Undo void', user);
        }

        await this.stock.consume(
          trx,
          order,
          { ...line, status: 'active', quantity: quantity.toFixed(4) },
          quantity,
          user,
          scope,
        );
      } else {
        await trx('pos_line_stock_movements')
          .withSchema(APP)
          .where({ line_id: line.id })
          .whereNull('reversed_at')
          .update({ reversible: true });

        /* FR-POS-054: the undone void is no longer waste */
        const waste = await trx('pos_waste_log')
          .withSchema(APP)
          .where({ line_id: line.id })
          .orderBy('created_at', 'desc')
          .select<{ id: string }[]>('id')
          .first();

        if (waste) {
          await trx('pos_waste_log')
            .withSchema(APP)
            .where({ id: waste.id })
            .delete();
        }
      }

      await this.events.append(
        trx,
        order.id,
        'operation_undone',
        user.claims.sub,
        {
          undone_seq: event.seq,
          undone_type: event.event_type,
          line_no: line.line_no,
          quantity: quantity.toFixed(4),
        },
        { lineId: line.id },
      );
    });
  }
}

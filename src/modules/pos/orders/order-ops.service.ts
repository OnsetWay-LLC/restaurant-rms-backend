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
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { WalletService } from '../../crm/wallet/wallet.service';
import { LoyaltyService } from '../../loyalty/points/loyalty.service';
import { PosAuthService } from '../auth/pos-auth.service';
import { TerminalsService } from '../terminals/terminals.service';

import { recalcDiscounts } from './discount-calc';
import type {
  MergeOrdersDto,
  MoveLinesDto,
  ReversePaymentDto,
  SplitOrderDto,
  TransferOrderDto,
} from './dto/ops.dto';
import { InvoicesService } from './invoices.service';
import { OrderEventsService } from './order-events.service';
import { OrdersService } from './orders.service';
import { PosPromotionsService } from './pos-promotions.service';
import { PosQrNotifyService } from './pos-qr-notify.service';
import { ACTIVE_STATUSES, EDITABLE_STATUSES } from './orders.types';
import type {
  OrderLineModifierRow,
  OrderLineRow,
  OrderRow,
  PaymentRow,
  TableRow,
} from './orders.types';

const APP = 'app';

/*
 * Operations around an open order: transfer (table / waiter), move lines,
 * merge bills, split by items or evenly, and reversing a payment.
 */
@Injectable()
export class OrderOpsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: OrdersService,
    private readonly invoices: InvoicesService,
    private readonly events: OrderEventsService,
    private readonly authorization: AuthorizationContextService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly wallet: WalletService,
    private readonly loyalty: LoyaltyService,
    private readonly promotions: PosPromotionsService,
    private readonly qr: PosQrNotifyService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- helpers ---------- */

  /* frees a table (and the tables merged into it) */
  private async releaseTable(trx: Knex.Transaction, tableId: string) {
    await trx('tbl_tables')
      .withSchema(APP)
      .where({ id: tableId })
      .update({ status: 'available', updated_at: new Date() });
    await trx('tbl_tables')
      .withSchema(APP)
      .where({ merged_into: tableId })
      .update({
        merged_into: null,
        status: 'available',
        updated_at: new Date(),
      });
  }

  private async loadOther(
    trx: Knex.Transaction,
    id: string,
    branchId: string,
  ): Promise<OrderRow> {
    const order = await trx('pos_orders')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<OrderRow[]>('*')
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    if (order.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'POS_ORDER_OTHER_BRANCH',
        message: 'The orders belong to different branches.',
      });
    }

    if (!EDITABLE_STATUSES.includes(order.status) || order.payable_total) {
      throw new ConflictException({
        code: 'POS_ORDER_NOT_EDITABLE',
        message: `The other order is ${order.status} or has payments.`,
      });
    }

    return order;
  }

  /* moves lines (all, or the given ones) to another order */
  private async relocate(
    trx: Knex.Transaction,
    from: OrderRow,
    to: OrderRow,
    lineIds: string[] | null,
  ): Promise<number> {
    const query = trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: from.id, status: 'active' })
      .orderBy('line_no');

    if (lineIds) void query.whereIn('id', lineIds);

    const lines = await query.select<OrderLineRow[]>('*');

    if (
      lines.length === 0 ||
      (lineIds && lines.length !== new Set(lineIds).size)
    ) {
      throw new UnprocessableEntityException({
        code: 'POS_LINE_NOT_FOUND',
        message: 'Some lines are not active lines of the order.',
      });
    }

    /*
     * P1: automatic discounts (promotion / vip_auto) do not block a move:
     * they are recomputed on both orders afterwards. Only a manual / comp
     * discount sitting on the lines keeps the "remove it first" rule.
     */
    const manualOnLines = await trx('pos_order_discount_lines as dl')
      .withSchema(APP)
      .join('pos_order_discounts as d', 'd.id', 'dl.discount_id')
      .whereIn(
        'dl.line_id',
        lines.map((l) => l.id),
      )
      .where('d.status', 'active')
      .whereIn('d.source', ['manual', 'comp'])
      .select<{ discount_id: string }[]>('dl.discount_id')
      .first();

    if (manualOnLines) {
      throw new UnprocessableEntityException({
        code: 'POS_LINE_HAS_DISCOUNT',
        message: 'Remove the discount from the lines before moving them.',
      });
    }

    const max = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: to.id })
      .max<{ max: number | null }>('line_no as max')
      .first();
    let next = max?.max ?? 0;

    for (const line of lines) {
      next += 1;
      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ order_id: to.id, line_no: next, updated_at: new Date() });
    }

    /* P1: promotion rows that pointed at the moved lines are dropped; the engine rebuilds them per order */
    await trx('pos_order_discounts')
      .withSchema(APP)
      .where({ order_id: from.id, source: 'promotion', status: 'active' })
      .whereIn(
        'line_id',
        lines.map((l) => l.id),
      )
      .update({
        status: 'removed',
        removed_at: new Date(),
        removed_by: from.opened_by,
      });

    /* B8: a free-item reward follows its line to the other order */
    await trx('pos_order_discounts')
      .withSchema(APP)
      .where({
        order_id: from.id,
        source: 'loyalty_reward',
        status: 'active',
      })
      .whereIn(
        'line_id',
        lines.map((l) => l.id),
      )
      .update({ order_id: to.id });

    return lines.length;
  }

  /* ---------- transfer (FR-POS-012) ---------- */

  async transfer(
    id: string,
    dto: TransferOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    if (dto.table_id === undefined && !dto.responsible_user_id) {
      throw new UnprocessableEntityException({
        code: 'POS_TRANSFER_EMPTY',
        message: 'Give a table or a waiter to transfer the order to.',
      });
    }

    let occupiedTable: string | null = null;
    let freedTable: string | null = null;
    const result = await this.orders.mutateOrder(
      id,
      user,
      scope,
      async (trx, order) => {
        const patch: Record<string, unknown> = {};
        const payload: Record<string, unknown> = {};

        if (dto.table_id !== undefined) {
          if (dto.table_id === order.table_id) {
            throw new UnprocessableEntityException({
              code: 'POS_TRANSFER_SAME_TABLE',
              message: 'The order is already on this table.',
            });
          }

          if (dto.table_id !== null) {
            if (order.order_type !== 'dine_in') {
              throw new UnprocessableEntityException({
                code: 'POS_TABLE_ONLY_DINE_IN',
                message: 'A table can only be set on a dine-in order.',
              });
            }

            const table = await trx('tbl_tables')
              .withSchema(APP)
              .where({ id: dto.table_id })
              .forUpdate()
              .select<TableRow[]>('*')
              .first();

            if (
              !table ||
              table.branch_id !== order.branch_id ||
              !table.is_active ||
              table.merged_into
            ) {
              throw new UnprocessableEntityException({
                code: 'POS_TABLE_INVALID',
                message: 'The table does not exist in this branch.',
              });
            }

            if (table.status !== 'available') {
              throw new ConflictException({
                code: 'POS_TABLE_NOT_AVAILABLE',
                message: `The table is ${table.status}.`,
              });
            }

            await trx('tbl_tables')
              .withSchema(APP)
              .where({ id: table.id })
              .update({ status: 'occupied', updated_at: new Date() });
            occupiedTable = table.id;
          }

          if (order.table_id) {
            await this.releaseTable(trx, order.table_id);
            freedTable = order.table_id;
          }

          patch.table_id = dto.table_id;
          payload.from_table_id = order.table_id;
          payload.to_table_id = dto.table_id;
        }

        if (dto.responsible_user_id) {
          const context = await this.authorization.getContext(
            dto.responsible_user_id,
          );

          if (
            !hasPermissionForBranch(
              context.assignments,
              'pos.order.create',
              order.branch_id,
            )
          ) {
            throw new UnprocessableEntityException({
              code: 'POS_WAITER_INVALID',
              message: 'This user cannot take orders in this branch.',
            });
          }

          patch.responsible_user_id = dto.responsible_user_id;
          payload.from_user_id = order.responsible_user_id;
          payload.to_user_id = dto.responsible_user_id;
        }

        try {
          await trx('pos_orders')
            .withSchema(APP)
            .where({ id: order.id })
            .update(patch);
        } catch (error) {
          if ((error as { code?: string }).code === '23505') {
            throw new ConflictException({
              code: 'POS_TABLE_OCCUPIED',
              message: 'The table already has an open order.',
            });
          }

          throw error;
        }

        await this.events.append(
          trx,
          order.id,
          'order_transferred',
          userId,
          payload,
        );
      },
      { statuses: ACTIVE_STATUSES, allowPayments: true },
    );

    /* QR hooks after commit (never throw) */
    await this.qr.freed(freedTable, 'order_moved');
    await this.qr.occupied(occupiedTable);

    return result;
  }

  /* ---------- move lines (FR-POS-046) ---------- */

  async moveLines(
    id: string,
    dto: MoveLinesDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    if (dto.target_order_id === id) {
      throw new UnprocessableEntityException({
        code: 'POS_MOVE_SAME_ORDER',
        message: 'Pick a different order.',
      });
    }

    return this.orders.mutateOrder(id, user, scope, async (trx, order) => {
      const target = await this.loadOther(
        trx,
        dto.target_order_id,
        order.branch_id,
      );
      const count = await this.relocate(trx, order, target, dto.line_ids);

      await recalcDiscounts(trx, target.id, this.promotions);
      await trx('pos_orders')
        .withSchema(APP)
        .where({ id: target.id })
        .update({ version: trx.raw('version + 1'), updated_at: new Date() });
      await this.events.append(trx, order.id, 'lines_moved_out', userId, {
        to_order_id: target.id,
        lines: count,
      });
      await this.events.append(trx, target.id, 'lines_moved_in', userId, {
        from_order_id: order.id,
        lines: count,
      });
    });
  }

  /* ---------- merge bills (D3) ---------- */

  async merge(
    id: string,
    dto: MergeOrdersDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    if (dto.source_order_id === id) {
      throw new UnprocessableEntityException({
        code: 'POS_MOVE_SAME_ORDER',
        message: 'Pick a different order.',
      });
    }

    let freedTable: string | null = null;
    const result = await this.orders.mutateOrder(
      id,
      user,
      scope,
      async (trx, order) => {
        const source = await this.loadOther(
          trx,
          dto.source_order_id,
          order.branch_id,
        );

        await this.relocate(trx, source, order, null);

        if (source.guests && order.guests) {
          await trx('pos_orders')
            .withSchema(APP)
            .where({ id: order.id })
            .update({ guests: Math.min(500, source.guests + order.guests) });
        }

        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: source.id })
          .update({
            status: 'merged',
            merged_into_order_id: order.id,
            closed_at: new Date(),
            locked_by: null,
            lock_expires_at: null,
            version: trx.raw('version + 1'),
            updated_at: new Date(),
          });

        if (source.table_id) {
          await this.releaseTable(trx, source.table_id);
          freedTable = source.table_id;
        }

        await this.promotions.reverse(trx, source.id, 'order_merged', userId);
        await this.events.append(trx, source.id, 'order_merged_away', userId, {
          into_order_id: order.id,
        });
        await this.events.append(trx, order.id, 'order_merged_in', userId, {
          from_order_id: source.id,
          from_daily_no: source.daily_no,
        });
      },
    );

    await this.qr.freed(freedTable, 'order_moved');

    return result;
  }

  /* ---------- split by items (D1) ---------- */

  async split(
    id: string,
    dto: SplitOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;
    const children: string[] = [];
    let freedTable: string | null = null;

    await this.orders.mutateOrder(id, user, scope, async (trx, order) => {
      const discount = await trx('pos_order_discounts')
        .withSchema(APP)
        .where({ order_id: order.id, status: 'active' })
        /* promotion rows are automatic: each part gets its own */
        .whereNot({ source: 'promotion' })
        .select<{ id: string }[]>('id')
        .first();

      if (discount) {
        throw new UnprocessableEntityException({
          code: 'POS_SPLIT_HAS_DISCOUNT',
          message: 'Remove the order discounts before splitting the bill.',
        });
      }

      for (const [index, part] of dto.parts.entries()) {
        if (part.lines.length === 0) {
          throw new UnprocessableEntityException({
            code: 'EMPTY_SPLIT_PART',
            message: 'A part of the split has no items.',
            part_no: index + 1,
          });
        }

        const counter = await trx.raw<{ rows: { last_no: number }[] }>(
          `INSERT INTO ${APP}.pos_order_counters (branch_id, business_date, last_no)
           VALUES (?, ?, 1)
           ON CONFLICT (branch_id, business_date)
           DO UPDATE SET last_no = ${APP}.pos_order_counters.last_no + 1
           RETURNING last_no`,
          [order.branch_id, order.business_date],
        );
        const [child] = await trx('pos_orders')
          .withSchema(APP)
          .insert({
            branch_id: order.branch_id,
            terminal_id: order.terminal_id,
            shift_id: order.shift_id,
            cash_session_id: order.cash_session_id,
            business_date: order.business_date,
            order_type: order.order_type,
            status: order.status === 'parked' ? 'confirmed' : order.status,
            daily_no: counter.rows[0].last_no,
            table_id: null,
            customer_id: order.customer_id,
            opened_by: order.opened_by,
            responsible_user_id: order.responsible_user_id,
            currency_code: order.currency_code,
            parent_order_id: order.id,
            split_label: part.label ?? `${index + 1}`,
          })
          .returning<OrderRow[]>('*');
        let moved = 0;
        let nextNo = 0;

        for (const item of part.lines) {
          const line = await trx('pos_order_lines')
            .withSchema(APP)
            .where({ id: item.line_id, order_id: order.id, status: 'active' })
            .forUpdate()
            .select<OrderLineRow[]>('*')
            .first();

          if (!line) {
            throw new UnprocessableEntityException({
              code: 'POS_LINE_NOT_FOUND',
              message: 'A line is not an active line of the order.',
              line_id: item.line_id,
            });
          }

          const have = new Decimal(line.quantity);
          const take = item.quantity ? new Decimal(item.quantity) : have;

          if (take.gt(have)) {
            throw new UnprocessableEntityException({
              code: 'POS_SPLIT_QUANTITY_EXCEEDS',
              message: 'More quantity than the line has left.',
              line_id: item.line_id,
              available: have.toFixed(4),
            });
          }

          nextNo += 1;

          if (take.eq(have)) {
            await trx('pos_order_lines')
              .withSchema(APP)
              .where({ id: line.id })
              .update({
                order_id: child.id,
                line_no: nextNo,
                updated_at: new Date(),
              });
          } else {
            if (line.kitchen_status !== 'pending') {
              throw new UnprocessableEntityException({
                code: 'POS_SPLIT_SENT_LINE_WHOLE',
                message:
                  'A line already sent to the kitchen is split whole only.',
                line_id: item.line_id,
              });
            }

            await trx('pos_order_lines')
              .withSchema(APP)
              .where({ id: line.id })
              .update({
                quantity: have.minus(take).toFixed(4),
                updated_at: new Date(),
              });

            const modifiers = await trx('pos_order_line_modifiers')
              .withSchema(APP)
              .where({ line_id: line.id })
              .select<OrderLineModifierRow[]>('*');
            const [copy] = await trx('pos_order_lines')
              .withSchema(APP)
              .insert({
                order_id: child.id,
                line_no: nextNo,
                item_id: line.item_id,
                name: line.name,
                names: line.names === null ? null : JSON.stringify(line.names),
                sku: line.sku,
                quantity: take.toFixed(4),
                unit_price: line.unit_price,
                modifiers_total: line.modifiers_total,
                price_source: line.price_source,
                tax_group_code: line.tax_group_code,
                discount_amount: 0,
                status: 'active',
                kitchen_status: line.kitchen_status,
                course: line.course,
                notes: line.notes,
                created_by: line.created_by,
              })
              .returning<OrderLineRow[]>('*');

            if (modifiers.length > 0) {
              await trx('pos_order_line_modifiers')
                .withSchema(APP)
                .insert(
                  modifiers.map((m) => ({
                    line_id: copy.id,
                    group_id: m.group_id,
                    option_id: m.option_id,
                    group_name: m.group_name,
                    name: m.name,
                    names: m.names === null ? null : JSON.stringify(m.names),
                    price_delta: m.price_delta,
                  })),
                );
            }
          }

          moved += 1;
        }

        children.push(child.id);
        await this.events.append(trx, child.id, 'order_created', userId, {
          split_from: order.id,
          split_label: child.split_label,
          lines: moved,
        });
      }

      const left = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ order_id: order.id, status: 'active' })
        .select<{ id: string }[]>('id')
        .first();

      if (!left) {
        await trx('pos_orders').withSchema(APP).where({ id: order.id }).update({
          status: 'cancelled',
          cancel_reason: 'split_into_children',
          closed_at: new Date(),
        });

        if (order.table_id) {
          await this.releaseTable(trx, order.table_id);
          freedTable = order.table_id;
        }

        await this.promotions.reverse(trx, order.id, 'order_split', userId);
      }

      for (const childId of children)
        await recalcDiscounts(trx, childId, this.promotions);

      await this.events.append(trx, order.id, 'order_split', userId, {
        children,
        emptied: !left,
      });
    });

    await this.qr.freed(freedTable, 'order_moved');

    const parent = await this.orders.get(id, user, scope);
    const parts = [];

    for (const childId of children) {
      parts.push(await this.orders.get(childId, user, scope));
    }

    return { parent, parts };
  }

  /* ---------- split evenly (D1) ---------- */

  async splitEqual(
    id: string,
    count: number,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.orders.get(id, user, scope);

    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id })
      .select<OrderRow[]>('*')
      .first();

    if (!order || !EDITABLE_STATUSES.includes(order.status)) {
      throw new ConflictException({
        code: 'POS_ORDER_NOT_EDITABLE',
        message: 'The order cannot be split now.',
      });
    }

    let total: Decimal;

    if (order.payable_total) {
      const paid = await this.db()('pos_payments')
        .withSchema(APP)
        .where({ order_id: id, status: 'completed' })
        .sum<{ sum: string | null }>('amount as sum')
        .first();

      total = new Decimal(order.payable_total).minus(paid?.sum ?? 0);
    } else {
      const quote = await this.invoices.quote(
        this.db(),
        order,
        user.claims.sub,
      );

      total = new Decimal(quote.result.totals.grand_total);
    }

    /* largest remainder in thousandths: the parts add up exactly */
    const units = total.mul(1000).toDecimalPlaces(0);
    const base = units.div(count).floor();
    const extra = units.minus(base.mul(count)).toNumber();
    const parts = Array.from({ length: count }, (_, i) => ({
      part_no: i + 1,
      amount: base
        .plus(i < extra ? 1 : 0)
        .div(1000)
        .toFixed(3),
    }));

    return { order_id: id, total: total.toFixed(3), parts };
  }

  /* ---------- reverse a payment ---------- */

  async reversePayment(
    orderId: string,
    paymentId: string,
    dto: ReversePaymentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const userId = user.claims.sub;

    return this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        let approvedBy = userId;
        let approvalChannel: 'pin' | 'remote' | null = null;

        if (
          !hasPermissionForBranch(
            user.authorization.assignments,
            'pos.payment.reverse',
            order.branch_id,
          )
        ) {
          if (!dto.approver_pin) {
            throw new ForbiddenException({
              code: 'POS_REVERSE_APPROVAL_REQUIRED',
              message: 'Reversing a payment needs a manager approval.',
            });
          }

          const terminal = await this.terminals.get(dto.terminal_id, scope);
          const approver = await this.posAuth.verifyApprover(
            terminal,
            dto.approver_pin,
            'pos.payment.reverse',
            null,
            ip,
          );

          approvedBy = approver.id;
          approvalChannel = approver.approval_channel;
        }

        const payment = await trx('pos_payments')
          .withSchema(APP)
          .where({ id: paymentId, order_id: order.id })
          .forUpdate()
          .select<PaymentRow[]>('*')
          .first();

        if (!payment || payment.status !== 'completed') {
          throw new UnprocessableEntityException({
            code: 'POS_PAYMENT_NOT_REVERSIBLE',
            message: 'The payment does not exist or was already reversed.',
          });
        }

        if (payment.method === 'cheque') {
          throw new UnprocessableEntityException({
            code: 'POS_CHEQUE_NOT_REVERSIBLE',
            message: 'A cheque is handled from the cheques screen.',
          });
        }

        await trx('pos_payments')
          .withSchema(APP)
          .where({ id: payment.id })
          .update({
            status: 'voided',
            voided_by: approvedBy,
            voided_at: new Date(),
            void_reason: dto.reason,
          });

        const left = await trx('pos_payments')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'completed' })
          .select<{ id: string }[]>('id')
          .first();

        /* nothing paid any more: the bill is open for changes again */
        if (!left) {
          await trx('pos_orders')
            .withSchema(APP)
            .where({ id: order.id })
            .update({ payable_total: null });
          /* PRM: the bill is open again; the promotions are re-evaluated */
          await this.promotions.reverse(
            trx,
            order.id,
            'payment_reversed',
            approvedBy,
          );
        }

        /* LOY: the points / card balance goes back (nothing was posted yet) */
        if (payment.method === 'loyalty_points') {
          await this.loyalty.restoreRedemption(trx, {
            paymentId: payment.id,
            userId: approvedBy,
            reason: dto.reason,
            idempotencyKey: `pos-void:${payment.id}`,
          });
        }

        if (payment.method === 'gift_card') {
          await this.loyalty.restoreGiftCardRedemption(trx, {
            paymentId: payment.id,
            userId: approvedBy,
            reason: dto.reason,
          });
        }

        if (payment.method === 'credit') {
          await this.wallet.restoreSpend(trx, {
            payment_id: payment.id,
            user_id: approvedBy,
            reason: dto.reason,
          });
        }

        await this.events.append(
          trx,
          order.id,
          'payment_reversed',
          userId,
          {
            payment_id: payment.id,
            method: payment.method,
            amount: payment.amount,
            approved_by: approvedBy,
            approval_channel: approvalChannel,
          },
          { reason: dto.reason },
        );
      },
      { statuses: EDITABLE_STATUSES, allowPayments: true },
    );
  }
}

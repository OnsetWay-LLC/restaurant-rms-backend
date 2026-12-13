import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { allergiesOfCustomers } from '../../crm/preferences/customer-allergies';
import type { BranchMenuItem } from '../../menu/menu-combos.types';
import { MenuBuilderService } from '../../menu/menu-builder.service';
import { MenuMealService } from '../../menu/menu-meal.service';
import { SclReadingsService } from '../../payments/scales/scl-readings.service';
import { HoldsService } from '../../quality/holds/holds.service';
import { ActivationGuardService } from '../../glue/activation-guard.service';
import { PosGuardsService } from '../../glue/pos-guards.service';
import type {
  BlacklistWarning,
  TableHold,
} from '../../glue/pos-guards.service';
import { TaxEngineService } from '../../tax/tax-engine.service';
import type { ComputeTaxDto } from '../../tax/dto/compute.dto';
import type { ComputeResult } from '../../tax/tax-engine.types';
import type { CashSessionRow, ShiftRow } from '../sessions/ses-common';

import type {
  AddLineDto,
  CreateOrderDto,
  ListOrdersQueryDto,
  ParkOrderDto,
  RemoveLineDto,
  UpdateLineDto,
  UpdateOrderDto,
} from './dto/order.dto';
import { recalcDiscounts } from './discount-calc';
import { OrderEventsService } from './order-events.service';
import { EDITABLE_STATUSES, LOCK_SECONDS } from './orders.types';
import type {
  OrderDiscountRow,
  OrderLineModifierRow,
  OrderLineRow,
  OrderRow,
  TableRow,
} from './orders.types';
import { PosMenuService } from './pos-menu.service';
import { PosPromotionsService } from './pos-promotions.service';
import { trackerTokenOf } from '../qr/qr-tracker-token';
import { PosQrNotifyService } from './pos-qr-notify.service';

const APP = 'app';

interface TerminalLite {
  id: string;
  branch_id: string;
  status: string;
}

function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

interface MealSnapshot {
  combo_id: string;
  name: string;
  names: unknown;
  quantity: number;
  unit_price: string;
  price: string;
  slots: unknown;
}

/* E8: the carrier line (the first of a meal) holds the snapshot */
function carrierOf(
  lines: OrderLineRow[],
  comboLineId: string,
): OrderLineRow | undefined {
  return lines.find(
    (l) => l.combo_line_id === comboLineId && l.combo_snapshot !== null,
  );
}

function mealRefOf(line: OrderLineRow, lines: OrderLineRow[]) {
  if (!line.combo_line_id) return null;

  const snap = carrierOf(lines, line.combo_line_id)?.combo_snapshot as
    MealSnapshot | undefined;

  if (!snap) return null;

  return {
    combo_id: snap.combo_id,
    combo_line_id: line.combo_line_id,
    name: snap.name,
    quantity: snap.quantity,
    unit_price: snap.unit_price,
    price: snap.price,
    charged: snap.price,
    discount: '0.0000',
    price_gap: null,
  };
}

function mealsOf(lines: OrderLineRow[]) {
  const ids = [
    ...new Set(
      lines.filter((l) => l.combo_line_id !== null).map((l) => l.combo_line_id),
    ),
  ] as string[];

  return ids.flatMap((comboLineId) => {
    const snap = carrierOf(lines, comboLineId)?.combo_snapshot as
      MealSnapshot | undefined;

    if (!snap) return [];

    const mine = lines.filter((l) => l.combo_line_id === comboLineId);

    return [
      {
        kind: 'combo',
        combo_line_id: comboLineId,
        combo_id: snap.combo_id,
        name: snap.name,
        names: snap.names,
        quantity: snap.quantity,
        unit_price: snap.unit_price,
        price: snap.price,
        status: mine.every((l) => l.status === 'active')
          ? 'active'
          : (mine[0]?.status ?? 'active'),
        slots: snap.slots,
        components: mine.map((l) => ({
          id: l.id,
          item_id: l.item_id,
          name: l.name,
          quantity: l.quantity,
          station_id: l.station_id,
          kitchen_status: l.kitchen_status,
        })),
      },
    ];
  });
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly events: OrderEventsService,
    private readonly posMenu: PosMenuService,
    private readonly taxEngine: TaxEngineService,
    private readonly promotions: PosPromotionsService,
    private readonly qr: PosQrNotifyService,
    private readonly holds: HoldsService,
    private readonly scale: SclReadingsService,
    private readonly activationGuard: ActivationGuardService,
    private readonly posGuards: PosGuardsService,
    private readonly builders: MenuBuilderService,
    private readonly meals: MenuMealService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* BR-QLT-08: an item made from a held / recalled batch cannot be ordered */
  async assertNotOnHold(menuItemId: string, branchId: string): Promise<void> {
    const check = await this.holds.checkMenuItem(menuItemId, branchId);

    if (check.on_hold) {
      throw new ConflictException({
        code: 'ITEM_ON_HOLD',
        message: 'This item is on a quality hold and cannot be ordered.',
        holds: check.holds,
      });
    }
  }

  /* ---------- access ---------- */

  private can(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string,
  ): boolean {
    return hasPermissionForBranch(
      user.authorization.assignments,
      code,
      branchId,
    );
  }

  /* B13: a cashier sees and edits only the orders he is responsible for */
  private assertOwnsOrView(
    order: OrderRow,
    user: AuthenticatedUserContext,
  ): void {
    if (
      order.responsible_user_id !== user.claims.sub &&
      !this.can(user, 'pos.order.view_all', order.branch_id)
    ) {
      throw new ForbiddenException({
        code: 'POS_ORDER_NOT_YOURS',
        message: 'This order belongs to another employee.',
      });
    }
  }

  private async loadOrder(
    q: Knex | Knex.Transaction,
    id: string,
    forUpdate: boolean,
  ): Promise<OrderRow> {
    const query = q('pos_orders').withSchema(APP).where({ id });

    if (forUpdate) void query.forUpdate();

    const order = await query.select<OrderRow[]>('*').first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    return order;
  }

  /* ---------- 30 s edit lock (B10) ---------- */

  private lockedByOther(order: OrderRow, userId: string): boolean {
    return (
      !!order.locked_by &&
      order.locked_by !== userId &&
      !!order.lock_expires_at &&
      order.lock_expires_at.getTime() > Date.now()
    );
  }

  private assertNotLocked(order: OrderRow, userId: string): void {
    if (this.lockedByOther(order, userId)) {
      throw new HttpException(
        {
          code: 'ORDER_LOCKED',
          message: 'The order is being edited by another employee.',
          locked_by: order.locked_by,
          lock_expires_at: order.lock_expires_at,
        },
        HttpStatus.LOCKED,
      );
    }
  }

  private async takeLock(
    trx: Knex.Transaction,
    order: OrderRow,
    userId: string,
  ): Promise<Date> {
    const expires = new Date(Date.now() + LOCK_SECONDS * 1000);

    await trx('pos_orders').withSchema(APP).where({ id: order.id }).update({
      locked_by: userId,
      lock_expires_at: expires,
    });

    return expires;
  }

  async acquireLock(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const order = await this.loadOrder(trx, id, true);

      assertBranchInScope(scope, order.branch_id);
      this.assertOwnsOrView(order, user);
      this.assertNotLocked(order, userId);

      const expires = await this.takeLock(trx, order, userId);

      return { order_id: id, locked_by: userId, lock_expires_at: expires };
    });
  }

  /* heartbeat is the same as acquiring again: only the holder may extend */
  async heartbeat(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.acquireLock(id, user, scope);
  }

  async releaseLock(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const order = await this.loadOrder(trx, id, true);

      assertBranchInScope(scope, order.branch_id);

      if (order.locked_by === userId) {
        await trx('pos_orders').withSchema(APP).where({ id }).update({
          locked_by: null,
          lock_expires_at: null,
        });
      }
    });

    return { order_id: id, released: true };
  }

  /* ---------- mutation wrapper ---------- */

  /* E10: the other active lines of the same meal (the meal is voided as a whole) */
  async mealSiblingIds(orderId: string, lineId: string): Promise<string[]> {
    const line = await this.db()('pos_order_lines')
      .withSchema(APP)
      .where({ id: lineId, order_id: orderId })
      .first<{ combo_line_id: string | null } | undefined>('combo_line_id');

    if (!line?.combo_line_id) return [];

    const rows = await this.db()('pos_order_lines')
      .withSchema(APP)
      .where({
        order_id: orderId,
        combo_line_id: line.combo_line_id,
        status: 'active',
      })
      .whereNot({ id: lineId })
      .orderBy('line_no', 'asc')
      .select<{ id: string }[]>('id');

    return rows.map((r) => r.id);
  }

  async mutateOrder(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    action: (trx: Knex.Transaction, order: OrderRow) => Promise<void>,
    options: { statuses?: string[]; allowPayments?: boolean } = {},
  ) {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const order = await this.loadOrder(trx, id, true);

      assertBranchInScope(scope, order.branch_id);

      if (!this.can(user, 'pos.order.update', order.branch_id)) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot change orders in this branch.',
        });
      }

      this.assertOwnsOrView(order, user);
      this.assertNotLocked(order, userId);

      const allowed = options.statuses ?? EDITABLE_STATUSES;

      if (!allowed.includes(order.status)) {
        throw new ConflictException({
          code: 'POS_ORDER_NOT_EDITABLE',
          message: `The order is ${order.status} and cannot be changed this way.`,
        });
      }

      /* once money is taken the bill is frozen */
      if (!options.allowPayments && order.payable_total !== null) {
        throw new ConflictException({
          code: 'POS_ORDER_HAS_PAYMENTS',
          message: 'The order has payments and can no longer be changed.',
        });
      }

      await action(trx, order);
      await recalcDiscounts(trx, order.id, this.promotions);
      await this.takeLock(trx, order, userId);
      await trx('pos_orders')
        .withSchema(APP)
        .where({ id })
        .update({ version: trx.raw('version + 1'), updated_at: new Date() });
    });

    return this.get(id, user, scope);
  }

  /* ---------- create ---------- */

  async create(
    dto: CreateOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;
    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: dto.terminal_id })
      .select<TerminalLite[]>('id', 'branch_id', 'status')
      .first();

    if (!terminal || terminal.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'POS_TERMINAL_INVALID',
        message: 'The terminal is not registered or was revoked.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);
    await this.activationGuard.assert(terminal.branch_id, 'POS');

    if (!this.can(user, 'pos.order.create', terminal.branch_id)) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot create orders in this branch.',
      });
    }

    if (dto.client_generated_id) {
      const existing = await this.db()('pos_orders')
        .withSchema(APP)
        .where({
          terminal_id: terminal.id,
          client_generated_id: dto.client_generated_id,
        })
        .select<{ id: string }[]>('id')
        .first();

      if (existing) return this.get(existing.id, user, scope);
    }

    if (dto.table_id && dto.order_type !== 'dine_in') {
      throw new UnprocessableEntityException({
        code: 'POS_TABLE_ONLY_DINE_IN',
        message: 'A table can only be set on a dine-in order.',
      });
    }

    if (dto.reservation_id && !dto.table_id) {
      throw new UnprocessableEntityException({
        code: 'POS_RESERVATION_NEEDS_TABLE',
        message: 'Seating a reservation needs the table_id.',
      });
    }

    /* filled inside the transaction (a holder object, so TypeScript keeps the declared type) */
    const guards: {
      hold: TableHold | null;
      customer: BlacklistWarning | null;
    } = { hold: null, customer: null };

    const orderId = await this.db().transaction(async (trx) => {
      /* A6: no sale without an open work period AND an open cash session */
      const shift = await trx('ses_shifts')
        .withSchema(APP)
        .where({ terminal_id: terminal.id, status: 'open' })
        .select<ShiftRow[]>('*')
        .first();

      if (!shift) {
        throw new ConflictException({
          code: 'POS_NO_OPEN_SHIFT',
          message: 'Open a work period on this terminal first.',
        });
      }

      const session = await trx('ses_cash_sessions')
        .withSchema(APP)
        .where({ terminal_id: terminal.id, status: 'open' })
        .select<CashSessionRow[]>('*')
        .first();

      if (!session) {
        throw new ConflictException({
          code: 'POS_NO_OPEN_CASH_SESSION',
          message: 'Open a cash session on this terminal first.',
        });
      }

      if (dto.table_id) {
        const table = await trx('tbl_tables')
          .withSchema(APP)
          .where({ id: dto.table_id })
          .forUpdate()
          .select<TableRow[]>('*')
          .first();

        if (
          !table ||
          table.branch_id !== terminal.branch_id ||
          !table.is_active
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

        /* X1_REMAINING: a booked reservation holds this table (glue pos_table_hold_mode) */
        guards.hold = await this.posGuards.enforceTableHold(trx, dto.table_id, {
          acknowledge: dto.acknowledge_table_hold,
          canOverride: this.can(
            user,
            'pos.table_hold.override',
            terminal.branch_id,
          ),
          reservationId: dto.reservation_id ?? null,
        });
      }

      if (dto.customer_id) {
        const customer = await trx('crm_customers')
          .withSchema(APP)
          .where({ id: dto.customer_id })
          .select<{ id: string }[]>('id')
          .first();

        if (!customer) {
          throw new UnprocessableEntityException({
            code: 'POS_CUSTOMER_NOT_FOUND',
            message: 'Customer was not found.',
          });
        }

        /* X1_REMAINING: CRM blacklist (glue crm_blacklist_mode) */
        guards.customer = await this.posGuards.checkCustomer(
          trx,
          dto.customer_id,
          this.can(user, 'pos.blacklist.override', terminal.branch_id),
        );
      }

      const counter = await trx.raw<{ rows: { last_no: number }[] }>(
        `INSERT INTO ${APP}.pos_order_counters (branch_id, business_date, last_no)
         VALUES (?, ?, 1)
         ON CONFLICT (branch_id, business_date)
         DO UPDATE SET last_no = ${APP}.pos_order_counters.last_no + 1
         RETURNING last_no`,
        [terminal.branch_id, shift.business_date],
      );
      const dailyNo = counter.rows[0].last_no;

      let order: OrderRow;

      try {
        [order] = await trx('pos_orders')
          .withSchema(APP)
          .insert({
            branch_id: terminal.branch_id,
            terminal_id: terminal.id,
            shift_id: shift.id,
            cash_session_id: session.id,
            business_date: shift.business_date,
            order_type: dto.order_type,
            daily_no: dailyNo,
            table_id: dto.table_id ?? null,
            guests: dto.guests ?? null,
            customer_id: dto.customer_id ?? null,
            opened_by: userId,
            responsible_user_id: userId,
            currency_code: session.currency_code,
            notes: dto.notes ?? null,
            client_generated_id: dto.client_generated_id ?? null,
            locked_by: userId,
            lock_expires_at: new Date(Date.now() + LOCK_SECONDS * 1000),
          })
          .returning<OrderRow[]>('*');
      } catch (error) {
        if (isUnique(error)) {
          throw new ConflictException({
            code: 'POS_TABLE_OCCUPIED',
            message: 'The table already has an open order.',
          });
        }

        throw error;
      }

      if (dto.table_id) {
        await trx('tbl_tables')
          .withSchema(APP)
          .where({ id: dto.table_id })
          .update({ status: 'occupied', updated_at: new Date() });
      }

      await this.events.append(trx, order.id, 'order_created', userId, {
        order_type: dto.order_type,
        daily_no: dailyNo,
        table_id: dto.table_id ?? null,
        guests: dto.guests ?? null,
        customer_id: dto.customer_id ?? null,
        shift_id: shift.id,
        cash_session_id: session.id,
        ...(guards.hold
          ? {
              table_hold_reservation: guards.hold.code,
              table_hold_acknowledged: dto.acknowledge_table_hold === true,
            }
          : {}),
        ...(guards.customer ? { blacklisted_customer: true } : {}),
        ...(dto.reservation_id
          ? { seated_reservation_id: dto.reservation_id }
          : {}),
      });

      if (dto.reservation_id && dto.table_id) {
        await this.posGuards.seatReservation(
          trx,
          dto.reservation_id,
          dto.table_id,
          terminal.branch_id,
          order.id,
          userId,
        );
      }

      return order.id;
    });

    /* QR: the table has its order now (after commit, never throws) */
    await this.qr.occupied(dto.table_id);

    const created = await this.get(orderId, user, scope);

    /* X1_REMAINING: soft warnings (modes warn / confirm / block-with-override) ride on the answer */
    if (guards.hold || guards.customer) {
      return {
        ...created,
        ...(guards.hold ? { table_hold: guards.hold } : {}),
        ...(guards.customer ? { customer_warning: guards.customer } : {}),
      };
    }

    return created;
  }

  async update(
    id: string,
    dto: UpdateOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.mutateOrder(id, user, scope, async (trx, order) => {
      const patch: Record<string, unknown> = {};

      if (dto.customer_id !== undefined) {
        const customer = await trx('crm_customers')
          .withSchema(APP)
          .where({ id: dto.customer_id })
          .select<{ id: string }[]>('id')
          .first();

        if (!customer) {
          throw new UnprocessableEntityException({
            code: 'POS_CUSTOMER_NOT_FOUND',
            message: 'Customer was not found.',
          });
        }

        /* X1_REMAINING: CRM blacklist (glue crm_blacklist_mode) */
        await this.posGuards.checkCustomer(
          trx,
          dto.customer_id,
          this.can(user, 'pos.blacklist.override', order.branch_id),
        );

        patch.customer_id = dto.customer_id;
      }

      if (dto.guests !== undefined) patch.guests = dto.guests;
      if (dto.notes !== undefined) patch.notes = dto.notes;

      if (Object.keys(patch).length === 0) return;

      await trx('pos_orders')
        .withSchema(APP)
        .where({ id: order.id })
        .update(patch);
      await this.events.append(
        trx,
        order.id,
        'order_updated',
        user.claims.sub,
        patch,
      );
    });
  }

  /* ---------- lines ---------- */

  private validateModifiers(item: BranchMenuItem, dto: AddLineDto) {
    const selected = dto.modifiers ?? [];
    const seen = new Set<string>();
    const picked: {
      group_id: string;
      option_id: string;
      group_name: string;
      name: string;
      names: unknown;
      price_delta: string;
    }[] = [];

    for (const selection of selected) {
      const group = item.modifier_groups.find(
        (g) => g.id === selection.group_id,
      );
      const option = group?.options.find((o) => o.id === selection.option_id);

      if (!group || !option) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_INVALID',
          message:
            'A selected modifier does not belong to this item or is not active.',
        });
      }

      if (seen.has(option.id)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_DUPLICATE',
          message: 'The same modifier option was selected twice.',
        });
      }

      seen.add(option.id);
      picked.push({
        group_id: group.id,
        option_id: option.id,
        group_name: group.name,
        name: option.name,
        names: option.names,
        price_delta: option.price_delta,
      });
    }

    for (const group of item.modifier_groups) {
      const count = picked.filter((p) => p.group_id === group.id).length;
      const min = Math.max(group.min_select, group.is_required ? 1 : 0);

      if (count < min || (group.max_select > 0 && count > group.max_select)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_COUNT',
          message: `Group "${group.name}" needs between ${min} and ${group.max_select || 'any'} options.`,
        });
      }
    }

    return picked;
  }

  async addLine(
    id: string,
    dto: AddLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.mutateOrder(id, user, scope, async (trx, order) => {
      if (dto.combo_id !== undefined) {
        await this.addMealLines(trx, order, dto, user);

        return;
      }

      const { item } = await this.posMenu.item(
        order.branch_id,
        order.order_type as 'dine_in',
        dto.item_id,
      );

      if (!item.available) {
        throw new UnprocessableEntityException({
          code: 'POS_ITEM_UNAVAILABLE',
          message: 'The item is not available now.',
          reason: item.unavailable_reason,
        });
      }

      await this.assertNotOnHold(item.id, order.branch_id);

      let unitPrice: number;

      if (item.is_open_price) {
        if (dto.open_price === undefined) {
          throw new UnprocessableEntityException({
            code: 'POS_OPEN_PRICE_REQUIRED',
            message: 'This item needs a price.',
          });
        }

        const min = item.min_amount === null ? 0 : Number(item.min_amount);
        const max =
          item.max_amount === null ? Infinity : Number(item.max_amount);

        if (dto.open_price < min || dto.open_price > max) {
          throw new UnprocessableEntityException({
            code: 'POS_OPEN_PRICE_RANGE',
            message: 'The price is outside the allowed range.',
          });
        }

        unitPrice = dto.open_price;
      } else {
        if (item.price === null) {
          throw new UnprocessableEntityException({
            code: 'POS_ITEM_NO_PRICE',
            message: 'The item has no price in this branch and channel.',
          });
        }

        if (dto.open_price !== undefined) {
          throw new UnprocessableEntityException({
            code: 'POS_PRICE_NOT_OPEN',
            message: 'This item has a fixed price.',
          });
        }

        unitPrice = Number(item.price);
      }

      /* N1_PAY: weighed item -> the quantity must come from a fresh scale reading */
      const weighed = await this.scale.checkLineWeight(trx, {
        scope: 'menu',
        itemId: item.id,
        quantity: dto.quantity,
        readingId: dto.scale_reading_id ?? null,
        branchId: order.branch_id,
      });

      const picked = this.validateModifiers(item, dto);
      /* E3/E4: the build-your-order picks are checked and priced from the published template */
      const built = await this.builders.resolve(
        order.branch_id,
        item,
        dto.builder,
      );
      const modifiersTotal = round3(
        picked.reduce((sum, p) => sum + Number(p.price_delta), 0) +
          Number(built?.extra ?? 0),
      );

      const last = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ order_id: order.id })
        .max<{ max: number | null }>('line_no as max')
        .first();
      const lineNo = (last?.max ?? 0) + 1;

      const [line] = await trx('pos_order_lines')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          line_no: lineNo,
          item_id: item.id,
          name: item.name,
          names: JSON.stringify(item.names ?? null),
          sku: item.sku,
          quantity: dto.quantity,
          unit_price: unitPrice,
          modifiers_total: modifiersTotal,
          builder: built ? JSON.stringify(built.snapshot) : null,
          builder_extra: built?.extra ?? '0.0000',
          price_source: item.price_source,
          tax_group_code: item.tax_group_code,
          course: dto.course ?? 1,
          notes: dto.notes ?? null,
          created_by: user.claims.sub,
        })
        .returning<OrderLineRow[]>('*');

      if (weighed) {
        await this.scale.consume(
          weighed.id,
          'pos_line',
          line.id,
          user.claims.sub,
          null,
          trx,
        );
      }

      if (picked.length > 0) {
        await trx('pos_order_line_modifiers')
          .withSchema(APP)
          .insert(
            picked.map((p) => ({
              line_id: line.id,
              group_id: p.group_id,
              option_id: p.option_id,
              group_name: p.group_name,
              name: p.name,
              names: JSON.stringify(p.names ?? null),
              price_delta: p.price_delta,
            })),
          );
      }

      await this.events.append(
        trx,
        order.id,
        'line_added',
        user.claims.sub,
        {
          line_no: lineNo,
          item_id: item.id,
          name: item.name,
          quantity: dto.quantity,
          unit_price: unitPrice,
          modifiers_total: modifiersTotal,
          modifiers: picked.map((p) => p.option_id),
          ...(built
            ? { builder: built.snapshot, builder_extra: built.extra }
            : {}),
          ...(weighed ? { scale_reading_id: weighed.id } : {}),
        },
        { lineId: line.id },
      );
    });
  }

  /*
   * E8: a meal becomes a group of ordinary lines, one per component, tied by
   * combo_line_id. The FIRST line carries the whole price (and the snapshot);
   * when its component has more than one unit per meal the rest of those units
   * go on a second, free line, so the carrier is always exactly "n meals x price".
   */
  private async addMealLines(
    trx: Knex.Transaction,
    order: OrderRow,
    dto: AddLineDto,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const menu = await this.posMenu.menu(
      order.branch_id,
      order.order_type as 'dine_in',
    );
    const meal = this.meals.resolve(menu, {
      combo_id: dto.combo_id as string,
      quantity: dto.quantity,
      combo: dto.combo,
    });

    for (const component of meal.components) {
      await this.assertNotOnHold(component.item.id, order.branch_id);
    }

    const comboLineId = randomUUID();
    const last = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .max<{ max: number | null }>('line_no as max')
      .first();
    let lineNo = last?.max ?? 0;
    const rows: {
      component: (typeof meal.components)[number];
      quantity: number;
      carrier: boolean;
    }[] = [];

    meal.components.forEach((component, index) => {
      if (index === 0) {
        rows.push({ component, quantity: meal.quantity, carrier: true });

        if (component.quantity > 1) {
          rows.push({
            component,
            quantity: (component.quantity - 1) * meal.quantity,
            carrier: false,
          });
        }
      } else {
        rows.push({
          component,
          quantity: component.quantity * meal.quantity,
          carrier: false,
        });
      }
    });

    for (const row of rows) {
      lineNo += 1;

      const [line] = await trx('pos_order_lines')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          line_no: lineNo,
          item_id: row.component.item.id,
          name: row.component.item.name,
          names: JSON.stringify(row.component.item.names ?? null),
          sku: row.component.item.sku,
          quantity: row.quantity,
          unit_price: row.carrier ? meal.price.unit_price : '0.0000',
          modifiers_total: 0,
          price_source: meal.combo.price_source,
          tax_group_code: meal.combo.tax_group_code,
          course: dto.course ?? 1,
          notes: dto.notes ?? null,
          combo_id: meal.combo.id,
          combo_line_id: comboLineId,
          combo_snapshot: row.carrier ? JSON.stringify(meal.snapshot) : null,
          created_by: user.claims.sub,
        })
        .returning<OrderLineRow[]>('*');

      /* priced inside the meal, so the rows carry the names only */
      if (row.component.modifiers.length > 0) {
        await trx('pos_order_line_modifiers')
          .withSchema(APP)
          .insert(
            row.component.modifiers.map((m) => ({
              line_id: line.id,
              group_id: m.group_id,
              option_id: m.option_id,
              group_name: m.group_name,
              name: m.name,
              names: JSON.stringify(m.names ?? null),
              price_delta: '0.0000',
            })),
          );
      }

      await this.events.append(
        trx,
        order.id,
        'line_added',
        user.claims.sub,
        {
          line_no: lineNo,
          item_id: row.component.item.id,
          name: row.component.item.name,
          quantity: row.quantity,
          unit_price: row.carrier ? meal.price.unit_price : '0.0000',
          combo_id: meal.combo.id,
          combo_line_id: comboLineId,
          ...(row.carrier ? { meal: meal.snapshot } : {}),
        },
        { lineId: line.id },
      );
    }
  }

  private async loadLine(
    trx: Knex.Transaction,
    orderId: string,
    lineId: string,
  ): Promise<OrderLineRow> {
    const line = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ id: lineId, order_id: orderId })
      .forUpdate()
      .select<OrderLineRow[]>('*')
      .first();

    if (!line || line.status !== 'active') {
      throw new NotFoundException({
        code: 'POS_LINE_NOT_FOUND',
        message: 'The line was not found on this order.',
      });
    }

    if (line.kitchen_status !== 'pending') {
      throw new ConflictException({
        code: 'POS_LINE_SENT',
        message:
          'The line was already sent to the kitchen; cancelling it needs a void with approval.',
      });
    }

    return line;
  }

  async updateLine(
    id: string,
    lineId: string,
    dto: UpdateLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.mutateOrder(id, user, scope, async (trx, order) => {
      const line = await this.loadLine(trx, order.id, lineId);
      const patch: Record<string, unknown> = {};

      if (dto.quantity !== undefined) patch.quantity = dto.quantity;

      /* N1_PAY: changing the quantity of a weighed item needs a new reading */
      let weighed: Awaited<ReturnType<SclReadingsService['checkLineWeight']>> =
        null;

      if (
        dto.quantity !== undefined &&
        !new Decimal(dto.quantity).eq(line.quantity)
      ) {
        weighed = await this.scale.checkLineWeight(trx, {
          scope: 'menu',
          itemId: line.item_id,
          quantity: dto.quantity,
          readingId: dto.scale_reading_id ?? null,
          branchId: order.branch_id,
        });
      }

      if (dto.course !== undefined) patch.course = dto.course;
      if (dto.notes !== undefined) patch.notes = dto.notes;

      if (Object.keys(patch).length === 0) return;

      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ ...patch, updated_at: new Date() });

      if (weighed) {
        await this.scale.consume(
          weighed.id,
          'pos_line',
          line.id,
          user.claims.sub,
          null,
          trx,
        );
      }

      await this.events.append(
        trx,
        order.id,
        'line_updated',
        user.claims.sub,
        { line_no: line.line_no, ...patch, was_quantity: line.quantity },
        { lineId: line.id },
      );
    });
  }

  async removeLine(
    id: string,
    lineId: string,
    dto: RemoveLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.mutateOrder(id, user, scope, async (trx, order) => {
      const line = await this.loadLine(trx, order.id, lineId);

      /* E8: removing any line of a meal removes the whole meal */
      const target = trx('pos_order_lines')
        .withSchema(APP)
        .where({ order_id: order.id, status: 'active' });

      if (line.combo_line_id)
        void target.where({ combo_line_id: line.combo_line_id });
      else void target.where({ id: line.id });

      await target.update({
        status: 'removed',
        removed_by: user.claims.sub,
        removed_at: new Date(),
        remove_reason: dto.reason ?? null,
        updated_at: new Date(),
      });
      await this.events.append(
        trx,
        order.id,
        'line_removed',
        user.claims.sub,
        { line_no: line.line_no, name: line.name, quantity: line.quantity },
        { lineId: line.id, reason: dto.reason ?? null },
      );
    });
  }

  /* ---------- status moves ---------- */

  async confirm(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const result = await this.mutateOrder(
      id,
      user,
      scope,
      async (trx, order) => {
        const active = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'active' })
          .select<{ id: string }[]>('id')
          .first();

        if (!active) {
          throw new UnprocessableEntityException({
            code: 'POS_ORDER_EMPTY',
            message: 'The order has no items.',
          });
        }

        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: order.id })
          .update({ status: 'confirmed' });
        await this.events.append(
          trx,
          order.id,
          'order_confirmed',
          user.claims.sub,
          {},
        );
      },
      { statuses: ['draft'] },
    );

    await this.qr.confirmed(id);

    return result;
  }

  /* B5: a parked order keeps its table */
  async park(
    id: string,
    dto: ParkOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.mutateOrder(id, user, scope, async (trx, order) => {
      await trx('pos_orders')
        .withSchema(APP)
        .where({ id: order.id })
        .update({ status: 'parked', locked_by: null, lock_expires_at: null });
      await this.events.append(
        trx,
        order.id,
        'order_parked',
        user.claims.sub,
        { from: order.status },
        { reason: dto.reason ?? null },
      );
    });
  }

  async resume(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    return this.mutateOrder(
      id,
      user,
      scope,
      async (trx, order) => {
        const parked = await trx('pos_order_events')
          .withSchema(APP)
          .where({ order_id: order.id, event_type: 'order_parked' })
          .orderBy('seq', 'desc')
          .select<{ payload: { from?: string } }[]>('payload')
          .first();
        const back = parked?.payload?.from ?? 'draft';

        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: order.id })
          .update({ status: back });
        await this.events.append(
          trx,
          order.id,
          'order_resumed',
          user.claims.sub,
          {
            to: back,
          },
        );
      },
      { statuses: ['parked'] },
    );
  }

  /* an order nothing was sent for can be cancelled; it frees the table */
  async cancel(
    id: string,
    dto: ParkOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    let freedTable: string | null = null;
    const result = await this.mutateOrder(
      id,
      user,
      scope,
      async (trx, order) => {
        const sent = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'active' })
          .whereNot({ kitchen_status: 'pending' })
          .select<{ id: string }[]>('id')
          .first();

        if (sent) {
          throw new ConflictException({
            code: 'POS_ORDER_HAS_SENT_LINES',
            message:
              'Items were already sent to the kitchen; use a void with approval.',
          });
        }

        if (!dto.reason) {
          throw new UnprocessableEntityException({
            code: 'POS_REASON_REQUIRED',
            message: 'A reason is required to cancel an order.',
          });
        }

        await trx('pos_orders').withSchema(APP).where({ id: order.id }).update({
          status: 'cancelled',
          cancel_reason: dto.reason,
          closed_at: new Date(),
          locked_by: null,
          lock_expires_at: null,
        });

        if (order.table_id) {
          await trx('tbl_tables')
            .withSchema(APP)
            .where({ id: order.table_id })
            .update({ status: 'available', updated_at: new Date() });
          freedTable = order.table_id;
        }

        /* PRM: pending applications are dropped, committed ones reversed */
        await this.promotions.reverse(
          trx,
          order.id,
          'order_cancelled',
          user.claims.sub,
        );
        await this.events.append(
          trx,
          order.id,
          'order_cancelled',
          user.claims.sub,
          { from: order.status },
          { reason: dto.reason },
        );
      },
      { statuses: ['draft', 'confirmed', 'parked'] },
    );

    await this.qr.freed(freedTable, 'cancelled');

    return result;
  }

  /* ---------- read ---------- */

  private async totals(order: OrderRow, lines: OrderLineRow[], userId: string) {
    const active = lines.filter((l) => l.status === 'active');

    if (active.length === 0) return { totals: null, error: null };

    const request = {
      branch_id: order.branch_id,
      channel: order.order_type,
      lines: active.map((line) => ({
        line_no: line.line_no,
        item_id: line.item_id,
        quantity: Number(line.quantity),
        unit_price: round3(
          Number(line.unit_price) + Number(line.modifiers_total),
        ),
        discount_amount: Number(line.discount_amount),
      })),
    } as ComputeTaxDto;

    try {
      const result: ComputeResult = await this.taxEngine.compute(
        request,
        userId,
        { preview: true },
      );

      return {
        totals: {
          currency_code: result.currency_code,
          price_includes_tax: result.price_includes_tax,
          ...result.totals,
          rounded_amount: result.rounded_amount,
          rounding_adjustment: result.rounding_adjustment,
          breakdown: result.breakdown,
          lines: result.lines.map((l) => ({
            line_no: l.line_no,
            net_amount: l.net_amount,
            sales_tax_amount: l.sales_tax_amount,
            special_tax_amount: l.special_tax_amount,
            line_total: l.line_total,
          })),
        },
        error: null,
      };
    } catch (error) {
      const body = (error as HttpException).getResponse?.() as
        { code?: string; message?: string } | undefined;

      return {
        totals: null,
        error: body?.code ?? 'POS_TOTALS_FAILED',
      };
    }
  }

  async get(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const order = await this.loadOrder(this.db(), id, false);

    assertBranchInScope(scope, order.branch_id);
    this.assertOwnsOrView(order, user);

    if (!this.can(user, 'pos.order.view', order.branch_id)) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view orders in this branch.',
      });
    }

    const lines = await this.db()('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: id })
      .orderBy('line_no')
      .select<OrderLineRow[]>('*');
    const modifiers = lines.length
      ? await this.db()('pos_order_line_modifiers')
          .withSchema(APP)
          .whereIn(
            'line_id',
            lines.map((l) => l.id),
          )
          .select<OrderLineModifierRow[]>('*')
      : [];
    const discounts = await this.db()('pos_order_discounts')
      .withSchema(APP)
      .where({ order_id: id, status: 'active' })
      .orderBy('created_at')
      .select<OrderDiscountRow[]>('*');
    const table = order.table_id
      ? await this.db()('tbl_tables')
          .withSchema(APP)
          .where({ id: order.table_id })
          .select<TableRow[]>('*')
          .first()
      : null;
    const { totals, error } = await this.totals(order, lines, user.claims.sub);
    /* B18: append-only call notes; D1: equal-split shares */
    const callNotes = await this.db()('pos_order_notes')
      .withSchema(APP)
      .where({ order_id: id })
      .orderBy('created_at')
      .select<
        {
          id: string;
          author_user_id: string;
          text: string;
          created_at: Date;
        }[]
      >('id', 'author_user_id', 'text', 'created_at');
    const splitShares = await this.db()('pos_split_shares')
      .withSchema(APP)
      .where({ order_id: id })
      .whereNot('status', 'cancelled')
      .orderBy('seat_no')
      .select<
        {
          id: string;
          seat_no: number;
          amount: string;
          status: string;
          payment_id: string | null;
        }[]
      >('id', 'seat_no', 'amount', 'status', 'payment_id');

    /* FR-CRM-005: allergies of the customer attached to the order (warning for the cashier and the kitchen) */
    const allergies = order.customer_id
      ? ((await allergiesOfCustomers(this.db(), [order.customer_id])).get(
          order.customer_id,
        ) ?? [])
      : [];

    return {
      ...order,
      /* C7: the follow-your-order token (null when the order has none yet) */
      tracker_token: await trackerTokenOf(
        this.db(),
        id,
        /* a takeaway / drive-thru order (no table) that is no longer a draft gets its token by itself */
        !order.table_id &&
          !['draft', 'cancelled', 'voided'].includes(order.status)
          ? { branchId: order.branch_id }
          : undefined,
      ),
      allergy_warnings: allergies,
      call_notes: callNotes,
      split_shares: splitShares,
      table: table
        ? { id: table.id, code: table.code, seats: table.seats }
        : null,
      locked_by_me:
        order.locked_by === user.claims.sub &&
        !!order.lock_expires_at &&
        order.lock_expires_at.getTime() > Date.now(),
      lines: lines.map((line) => ({
        ...line,
        modifiers: modifiers.filter((m) => m.line_id === line.id),
        combo_ref: mealRefOf(line, lines),
      })),
      meals: mealsOf(lines),
      discounts,
      totals,
      totals_error: error,
    };
  }

  async list(
    query: ListOrdersQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;
    const q = this.db()('pos_orders as o')
      .withSchema(APP)
      .orderBy('o.created_at', 'desc')
      .limit(query.limit ?? 50);

    applyBranchScope(q, 'o.branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('o.branch_id', query.branch_id);
    }

    if (query.status) void q.where('o.status', query.status);
    if (query.table_id) void q.where('o.table_id', query.table_id);
    if (query.business_date)
      void q.where('o.business_date', query.business_date);

    /* B13: own orders only, unless the branch grants view_all */
    const branches = await this.db()('branches')
      .withSchema(APP)
      .select<{ id: string }[]>('id');
    const viewAll = branches
      .map((b) => b.id)
      .filter((b) => this.can(user, 'pos.order.view_all', b));

    void q.where((w) => {
      void w.where('o.responsible_user_id', userId);

      if (viewAll.length > 0) void w.orWhereIn('o.branch_id', viewAll);
    });

    /* C8: source_channel / notes / paid_at come with o.*; kiosk_payment tells card from counter on kiosk orders */
    const rows = await q.select<
      (OrderRow & {
        source_channel: string | null;
        kiosk_payment: string | null;
      })[]
    >(
      'o.*',
      this.db().raw(
        `(SELECT k.payment_method FROM ${APP}.qr_kiosk_orders k WHERE k.pos_order_id = o.id ORDER BY k.created_at DESC LIMIT 1) AS kiosk_payment`,
      ),
    );

    return { items: rows };
  }

  async trail(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const order = await this.loadOrder(this.db(), id, false);

    assertBranchInScope(scope, order.branch_id);
    this.assertOwnsOrView(order, user);

    return {
      order_id: id,
      integrity: await this.events.verify(id),
      events: await this.events.list(id),
    };
  }
}

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';
import { ZonesService } from '../zones/zones.service';
import { DlvMapBridge } from './dlv-map-bridge.service';

import type {
  AdjustPromiseDto,
  ChangeAddressDto,
  CreateDeliveryOrderDto,
  DecideFailedDto,
  FailDeliveryDto,
  ListDeliveryOrdersQueryDto,
  OneTimeAddressDto,
  TransitionDto,
} from './dto/ops.dto';
import {
  ACTIVE_DRIVER_STATES,
  OPEN_STATES,
  TERMINAL,
  TRANSITIONS,
} from './ops.constants';
import {
  addMinutes,
  applyScope,
  businessToday,
  cleanPhone,
  d,
  DlvEventsService,
  fail,
  loadSettings,
  m4,
  minutesBetween,
  pageOf,
} from './ops.common';
import type { OpsSettings, Page, Trx } from './ops.common';

export interface DeliveryOrderRow {
  id: string;
  order_no: string;
  branch_id: string;
  pos_order_id: string | null;
  customer_id: string | null;
  address_id: string | null;
  source: string;
  recipient_name: string;
  recipient_phone: string;
  address: Record<string, unknown>;
  latitude: string | null;
  longitude: string | null;
  zone_id: string | null;
  zone_name: string | null;
  currency_code: string;
  subtotal: string;
  delivery_fee: string;
  discount_total: string;
  total_amount: string;
  payment_mode: string;
  cash_to_collect: string;
  cash_collected: string | null;
  status: string;
  notes: string | null;
  confirmed_at: Date | null;
  promised_at: Date | null;
  original_promised_at: Date | null;
  promise_adjust_reason: string | null;
  preparing_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  out_for_delivery_at: Date | null;
  delivered_at: Date | null;
  closed_at: Date | null;
  driver_id: string | null;
  trip_id: string | null;
  attempt_no: number;
  failure_reason: string | null;
  return_disposition: unknown;
  sla_status: string | null;
  delay_minutes: number | null;
  is_late: boolean;
  rejected_by_driver: boolean;
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date | null;
}

export interface MoveContext {
  userId: string | null;
  settings: OpsSettings;
  reason?: string;
  occurredAt?: Date;
  latitude?: number;
  longitude?: number;
  channel?: string;
  cashCollected?: number;
  force?: boolean;
  /* dispatch keeps the driver on the order when it moves to assigned */
  driverId?: string | null;
}

export interface AddressSnapshot {
  address: Record<string, unknown>;
  latitude: number | null;
  longitude: number | null;
  area: string | null;
  customer_id: string | null;
  address_id: string | null;
}

interface CrmAddressRow {
  id: string;
  customer_id: string;
  line1: string;
  line2: string | null;
  city: string | null;
  area: string | null;
  building: string | null;
  notes: string | null;
  latitude: string | null;
  longitude: string | null;
}

interface PosOrderLite {
  id: string;
  branch_id: string;
  order_type: string;
  status: string;
  customer_id: string | null;
  currency_code: string;
}

@Injectable()
export class DlvOrdersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly zones: ZonesService,
    private readonly events: DlvEventsService,
    private readonly mapBridge: DlvMapBridge,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ create ----------------------------- */

  async create(
    dto: CreateDeliveryOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    idempotencyKey?: string,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const key = idempotencyKey?.trim() || null;

    if (key) {
      const existing = await first<{ id: string }>(
        this.db.from(`${S}.dlv_orders`).select('id').where({
          idempotency_key: key,
        }),
      );

      if (existing) return this.get(existing.id, scope);
    }

    const settings = await loadSettings(this.db);
    const branch = await first<{ id: string; currency_code: string }>(
      this.db
        .from(`${S}.branches`)
        .select('id', 'currency_code')
        .where({ id: dto.branch_id }),
    );

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    let pos: PosOrderLite | undefined;
    let posSubtotal: string | null = null;

    if (dto.pos_order_id) {
      pos = await first<PosOrderLite>(
        this.db
          .from(`${S}.pos_orders`)
          .select(
            'id',
            'branch_id',
            'order_type',
            'status',
            'customer_id',
            'currency_code',
          )
          .where({ id: dto.pos_order_id }),
      );

      if (!pos) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'POS order was not found.',
        });
      }

      if (pos.branch_id !== dto.branch_id) {
        fail(
          'DLV_POS_ORDER_BRANCH',
          'The POS order belongs to another branch.',
        );
      }

      if (pos.order_type !== 'delivery') {
        fail(
          'DLV_POS_ORDER_NOT_DELIVERY',
          'The POS order type must be delivery.',
        );
      }

      const linked = await first<{ id: string }>(
        this.db
          .from(`${S}.dlv_orders`)
          .select('id')
          .where({ pos_order_id: pos.id }),
      );

      if (linked) {
        throw new ConflictException({
          code: 'DLV_POS_ORDER_ALREADY_LINKED',
          message: 'A delivery order already exists for this POS order.',
          delivery_order_id: linked.id,
        });
      }

      const sum = await this.db.raw<{ rows: { total: string }[] }>(
        `SELECT COALESCE(SUM(quantity * (unit_price + modifiers_total) - discount_amount), 0)::text AS total
           FROM ${S}.pos_order_lines
          WHERE order_id = ? AND status = 'active'`,
        [pos.id],
      );

      posSubtotal = sum.rows[0].total;
    }

    const snapshot = await this.snapshotAddress(
      dto.address_id,
      dto.address,
      dto.customer_id ?? pos?.customer_id ?? null,
    );
    const destination = await this.mapBridge.resolveDestination(snapshot);

    snapshot.latitude = destination.latitude;
    snapshot.longitude = destination.longitude;

    const customer = snapshot.customer_id
      ? await first<{ name: string; phone: string }>(
          this.db
            .from(`${S}.crm_customers`)
            .select('name', 'phone')
            .where({ id: snapshot.customer_id }),
        )
      : undefined;
    const recipientName = (dto.recipient_name ?? customer?.name ?? '').trim();
    const phone = cleanPhone(dto.recipient_phone ?? customer?.phone ?? '');

    if (!phone) {
      fail('DLV_PHONE_INVALID', 'A valid phone number is required.');
    }

    if (!recipientName) {
      fail('DLV_RECIPIENT_REQUIRED', 'The recipient name is required.');
    }

    const subtotalValue = dto.subtotal ?? posSubtotal;

    if (subtotalValue === null || subtotalValue === undefined) {
      fail(
        'DLV_SUBTOTAL_REQUIRED',
        'Send subtotal or a POS order that has lines.',
      );
    }

    const subtotal = d(subtotalValue);
    const discount = d(dto.discount_total);
    const resolution = await this.zones.resolve(
      {
        branch_id: dto.branch_id,
        latitude: snapshot.latitude ?? undefined,
        longitude: snapshot.longitude ?? undefined,
        area: snapshot.area ?? undefined,
        order_amount: subtotal.minus(discount).toNumber(),
      },
      scope,
    );

    if (resolution.below_min_order) {
      fail(
        'DLV_BELOW_MIN_ORDER',
        'The order is below the minimum of the delivery zone.',
        {
          min_order_amount: resolution.min_order_amount,
          amount_missing: resolution.amount_missing,
        },
      );
    }

    const fee = d(resolution.delivery_fee);
    const total = subtotal.minus(discount).plus(fee);
    const mode = dto.payment_mode ?? 'cod_cash';
    const now = new Date();
    const eta = resolution.eta_minutes ?? settings.default_eta_minutes;

    const id = await this.db.transaction(async (trx) => {
      const seq = await trx.raw<{ rows: { n: string }[] }>(
        `SELECT nextval('${S}.dlv_order_no_seq')::text AS n`,
      );
      const orderNo = `DLV-${seq.rows[0].n.padStart(6, '0')}`;
      const [row] = await trx('dlv_orders')
        .withSchema(S)
        .insert({
          order_no: orderNo,
          branch_id: dto.branch_id,
          pos_order_id: pos?.id ?? null,
          customer_id: snapshot.customer_id,
          address_id: snapshot.address_id,
          source: dto.source ?? 'pos',
          recipient_name: recipientName,
          recipient_phone: phone,
          address: JSON.stringify(snapshot.address),
          latitude: snapshot.latitude,
          longitude: snapshot.longitude,
          zone_id: resolution.zone.id,
          zone_name: resolution.zone.name,
          currency_code: pos?.currency_code ?? branch.currency_code,
          subtotal: m4(subtotal),
          delivery_fee: m4(fee),
          discount_total: m4(discount),
          total_amount: m4(total),
          payment_mode: mode,
          cash_to_collect: mode === 'cod_cash' ? m4(total) : '0.0000',
          status: 'new',
          notes: dto.notes ?? null,
          promised_at: addMinutes(now, eta),
          original_promised_at: addMinutes(now, eta),
          idempotency_key: key,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.history(trx, row.id, null, 'new', {
        userId: user.claims.sub,
        settings,
      });

      return row.id;
    });

    await this.mapBridge.onCreated(id);

    return this.get(id, scope);
  }

  /* resolves a saved CRM address or a one-time address */
  async snapshotAddress(
    addressId: string | undefined,
    oneTime: OneTimeAddressDto | undefined,
    customerId: string | null,
  ): Promise<AddressSnapshot> {
    if (addressId) {
      const row = await first<CrmAddressRow>(
        this.db
          .from(`${S}.crm_customer_addresses`)
          .select('*')
          .where({ id: addressId }),
      );

      if (!row) {
        throw new NotFoundException({
          code: 'ADDRESS_NOT_FOUND',
          message: 'Customer address was not found.',
        });
      }

      if (customerId && row.customer_id !== customerId) {
        fail(
          'DLV_ADDRESS_CUSTOMER_MISMATCH',
          'The address belongs to another customer.',
        );
      }

      return {
        address: {
          line1: row.line1,
          line2: row.line2,
          city: row.city,
          area: row.area,
          building: row.building,
          notes: row.notes,
        },
        latitude: row.latitude === null ? null : Number(row.latitude),
        longitude: row.longitude === null ? null : Number(row.longitude),
        area: row.area,
        customer_id: row.customer_id,
        address_id: row.id,
      };
    }

    if (!oneTime) {
      fail('DLV_ADDRESS_REQUIRED', 'Send address_id or a one-time address.');
    }

    const a = oneTime;

    return {
      address: {
        line1: a.line1,
        line2: a.line2 ?? null,
        city: a.city ?? null,
        area: a.area ?? null,
        building: a.building ?? null,
        notes: a.notes ?? null,
      },
      latitude: a.latitude ?? null,
      longitude: a.longitude ?? null,
      area: a.area ?? null,
      customer_id: customerId,
      address_id: null,
    };
  }

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListDeliveryOrdersQueryDto,
    scope: DataScope,
  ): Promise<Page<DeliveryOrderRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_orders as o`);

    applyScope(base, scope, 'o.branch_id');

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void base.where('o.branch_id', query.branch_id);
    }

    if (query.status) {
      void base.whereIn('o.status', query.status.split(','));
    }

    if (query.driver_id) void base.where('o.driver_id', query.driver_id);
    if (query.from) void base.where('o.created_at', '>=', query.from);
    if (query.to) {
      void base.where('o.created_at', '<', `${query.to}T23:59:59.999Z`);
    }
    if (query.late) void base.where('o.is_late', query.late === 'true');

    const total = await first<{ count: string }>(
      base.clone().count('o.id as count'),
    );
    const items = await many<DeliveryOrderRow>(
      base
        .clone()
        .select('o.*')
        .orderBy('o.created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async load(id: string, db: Db = this.db): Promise<DeliveryOrderRow> {
    const row = await first<DeliveryOrderRow>(
      db.from(`${S}.dlv_orders`).select('*').where({ id }),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_ORDER_NOT_FOUND',
        message: 'Delivery order was not found.',
      });
    }

    return row;
  }

  async get(id: string, scope: DataScope) {
    const order = await this.load(id);

    assertBranchInScope(scope, order.branch_id);

    const settings = await loadSettings(this.db);
    const [history, attempts, assignment, driver] = await Promise.all([
      many<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_order_history`)
          .select('*')
          .where({ order_id: id })
          .orderBy('occurred_at', 'asc'),
      ),
      many<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_attempts`)
          .select('*')
          .where({ order_id: id })
          .orderBy('attempt_no', 'asc'),
      ),
      first<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_assignments`)
          .select('*')
          .where({ order_id: id, status: 'active' }),
      ),
      order.driver_id
        ? first<{ id: string; name: string; phone: string }>(
            this.db
              .from(`${S}.dlv_drivers`)
              .select('id', 'name', 'phone')
              .where({ id: order.driver_id }),
          )
        : Promise.resolve(undefined),
    ]);

    return {
      ...order,
      is_late_now: this.isLateNow(order, settings),
      history,
      attempts,
      assignment: assignment ?? null,
      driver: driver ?? null,
    };
  }

  private isLateNow(order: DeliveryOrderRow, settings: OpsSettings): boolean {
    if (!order.promised_at || TERMINAL.includes(order.status)) return false;

    return (
      Date.now() >
      addMinutes(order.promised_at, settings.grace_minutes).getTime()
    );
  }

  async board(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const settings = await loadSettings(this.db);
    const rows = await many<DeliveryOrderRow & { driver_name: string | null }>(
      this.db
        .from(`${S}.dlv_orders as o`)
        .leftJoin(`${S}.dlv_drivers as dr`, 'dr.id', 'o.driver_id')
        .select('o.*', 'dr.name as driver_name')
        .where('o.branch_id', branchId)
        .whereIn('o.status', OPEN_STATES)
        .orderBy('o.promised_at', 'asc'),
    );
    const columns: Record<string, unknown[]> = {};

    for (const status of OPEN_STATES) columns[status] = [];

    for (const row of rows) {
      columns[row.status].push({
        id: row.id,
        order_no: row.order_no,
        recipient_name: row.recipient_name,
        zone_name: row.zone_name,
        total_amount: row.total_amount,
        payment_mode: row.payment_mode,
        promised_at: row.promised_at,
        minutes_left:
          row.promised_at === null
            ? null
            : minutesBetween(new Date(), row.promised_at),
        is_late: this.isLateNow(row, settings),
        attempt_no: row.attempt_no,
        second_attempt: row.attempt_no > 1,
        rejected_by_driver: row.rejected_by_driver,
        driver_id: row.driver_id,
        driver_name: row.driver_name,
        version: row.version,
      });
    }

    return { branch_id: branchId, columns, total_open: rows.length };
  }

  /* ------------------------------ transitions ----------------------------- */

  async transition(
    id: string,
    dto: TransitionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (dto.to === 'failed_delivery') {
        fail(
          'DLV_USE_FAIL_ACTION',
          'Use the fail action to record a failed delivery.',
        );
      }

      if (['assigned', 'ready_for_dispatch'].includes(dto.to)) {
        if (!(dto.to === 'ready_for_dispatch' && order.status !== 'assigned')) {
          fail(
            'DLV_USE_DISPATCH',
            'Assign and unassign drivers through the dispatch routes.',
          );
        }
      }

      await this.move(trx, order, dto.to, {
        userId: user.claims.sub,
        settings,
        reason: dto.reason,
        occurredAt: dto.occurred_at ? new Date(dto.occurred_at) : undefined,
        latitude: dto.latitude,
        longitude: dto.longitude,
        cashCollected: dto.cash_collected,
        channel: 'web',
      });
    });

    return this.get(id, scope);
  }

  async force(
    id: string,
    to: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (!(to in TRANSITIONS)) {
        fail('DLV_INVALID_STATUS', `Unknown status ${to}.`);
      }

      await this.applyMove(trx, order, to, {
        userId: user.claims.sub,
        settings,
        reason: `FORCED: ${reason}`,
        force: true,
        channel: 'web',
      });
    });

    return this.get(id, scope);
  }

  async lock(trx: Trx, id: string): Promise<DeliveryOrderRow> {
    const row = await first<DeliveryOrderRow>(
      trx.from(`${S}.dlv_orders`).select('*').where({ id }).forUpdate(),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_ORDER_NOT_FOUND',
        message: 'Delivery order was not found.',
      });
    }

    return row;
  }

  /*
   * One checked step of the state machine (FR-DLV-005). Used by this
   * service and by dispatch (assign / unassign).
   */
  async move(
    trx: Trx,
    order: DeliveryOrderRow,
    to: string,
    ctx: MoveContext,
  ): Promise<DeliveryOrderRow> {
    if (TERMINAL.includes(order.status)) {
      throw new ForbiddenException({
        code: 'DLV_TERMINAL_STATE',
        message: `The order is ${order.status}; only delivery.status.force can reopen it.`,
        status: order.status,
      });
    }

    const allowed = TRANSITIONS[order.status] ?? [];

    if (!allowed.includes(to)) {
      fail(
        'DLV_INVALID_TRANSITION',
        `Cannot move a ${order.status} order to ${to}.`,
        { current: order.status, allowed },
      );
    }

    return this.applyMove(trx, order, to, ctx);
  }

  private async applyMove(
    trx: Trx,
    order: DeliveryOrderRow,
    to: string,
    ctx: MoveContext,
  ): Promise<DeliveryOrderRow> {
    const now = new Date();
    let occurred = ctx.occurredAt ?? now;

    if (occurred.getTime() > now.getTime()) occurred = now;
    if (occurred.getTime() < order.created_at.getTime()) {
      occurred = order.created_at;
    }

    if (to === 'delivered' && !ctx.force) {
      await this.mapBridge.assertProof(order.id, order.branch_id);
    }

    const patch: Record<string, unknown> = {
      status: to,
      version: order.version + 1,
      updated_at: now,
    };

    switch (to) {
      case 'confirmed': {
        patch.confirmed_at = occurred;

        const promised = await this.promiseFor(
          trx,
          order,
          ctx.settings,
          occurred,
        );

        patch.promised_at = promised;
        patch.original_promised_at = promised;
        break;
      }
      case 'preparing':
        patch.preparing_at = occurred;
        break;
      case 'ready_for_dispatch':
        patch.ready_at = occurred;
        patch.driver_id = null;
        patch.trip_id = null;
        patch.assigned_at = null;
        break;
      case 'assigned':
        patch.assigned_at = occurred;
        patch.driver_id = ctx.driverId ?? order.driver_id;
        patch.rejected_by_driver = false;
        break;
      case 'picked_up':
        patch.picked_up_at = occurred;
        break;
      case 'out_for_delivery':
        patch.out_for_delivery_at = occurred;
        patch.picked_up_at = order.picked_up_at ?? occurred;
        break;
      case 'delivered': {
        patch.delivered_at = occurred;
        patch.closed_at = occurred;

        const base = order.original_promised_at ?? order.promised_at;

        if (base) {
          const limit = addMinutes(base, ctx.settings.grace_minutes);
          const late = occurred.getTime() > limit.getTime();

          patch.sla_status = late ? 'late' : 'on_time';
          patch.delay_minutes = late
            ? Math.max(0, minutesBetween(base, occurred))
            : 0;
          patch.is_late = late;
        }

        break;
      }
      case 'failed_delivery':
        break;
      case 'returned':
      case 'cancelled':
        patch.closed_at = occurred;
        break;
      default:
        break;
    }

    const [updated] = await trx('dlv_orders')
      .withSchema(S)
      .where({ id: order.id, version: order.version })
      .update(patch)
      .returning<DeliveryOrderRow[]>('*');

    if (!updated) {
      throw new ConflictException({
        code: 'DLV_ORDER_VERSION_CONFLICT',
        message: 'The order was changed by someone else; reload it.',
      });
    }

    await this.history(trx, order.id, order.status, to, ctx, occurred);

    if (to === 'delivered') await this.onDelivered(trx, updated, ctx);

    if (
      ['returned', 'cancelled', 'delivered', 'failed_delivery'].includes(to)
    ) {
      await trx('dlv_assignments')
        .withSchema(S)
        .where({ order_id: order.id, status: 'active' })
        .update({
          status:
            to === 'delivered' || to === 'failed_delivery'
              ? 'done'
              : 'released',
          released_at: now,
        });
    }

    const driverId = updated.driver_id ?? order.driver_id;

    if (driverId) await this.refreshDriver(trx, driverId);

    this.events.emit({
      kind: 'delivery.status.changed',
      order_id: order.id,
      branch_id: order.branch_id,
      status: to,
      driver_id: updated.driver_id,
      at: now.toISOString(),
    });

    return updated;
  }

  private async onDelivered(
    trx: Trx,
    order: DeliveryOrderRow,
    ctx: MoveContext,
  ): Promise<void> {
    if (order.payment_mode !== 'cod_cash' || !order.driver_id) return;

    const collected = d(ctx.cashCollected ?? order.cash_to_collect);

    await trx('dlv_orders')
      .withSchema(S)
      .where({ id: order.id })
      .update({ cash_collected: m4(collected) });

    if (!collected.gt(0)) return;

    await trx('dlv_driver_cash_movements')
      .withSchema(S)
      .insert({
        driver_id: order.driver_id,
        branch_id: order.branch_id,
        movement_type: 'collected',
        amount: m4(collected),
        order_id: order.id,
        business_date: await businessToday(trx),
        created_by: ctx.userId,
      })
      .onConflict(
        trx.raw('(order_id, movement_type) WHERE order_id IS NOT NULL'),
      )
      .ignore();
  }

  /* on_delivery follows the number of active orders (capacity, FR-DLV-003) */
  async refreshDriver(trx: Trx, driverId: string): Promise<void> {
    const count = await first<{ n: string }>(
      trx
        .from(`${S}.dlv_orders`)
        .count('id as n')
        .where({ driver_id: driverId })
        .whereIn('status', ACTIVE_DRIVER_STATES),
    );
    const driver = await first<{ availability_status: string }>(
      trx
        .from(`${S}.dlv_drivers`)
        .select('availability_status')
        .where({ id: driverId }),
    );

    if (!driver) return;

    const active = Number(count?.n ?? 0);
    const next =
      active > 0 && driver.availability_status === 'available'
        ? 'on_delivery'
        : active === 0 && driver.availability_status === 'on_delivery'
          ? 'available'
          : null;

    if (next) {
      await trx('dlv_drivers')
        .withSchema(S)
        .where({ id: driverId })
        .update({ availability_status: next, status_changed_at: new Date() });
    }
  }

  private async promiseFor(
    db: Db,
    order: DeliveryOrderRow,
    settings: OpsSettings,
    from: Date,
  ): Promise<Date> {
    const zone = order.zone_id
      ? await first<{ eta_minutes: number | null }>(
          db
            .from(`${S}.dlv_zones`)
            .select('eta_minutes')
            .where({ id: order.zone_id }),
        )
      : undefined;
    const eta = zone?.eta_minutes ?? settings.default_eta_minutes;
    const wait = await db.raw<{ rows: { avg: string }[] }>(
      `SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (assigned_at - ready_at)) / 60), 0)::text AS avg
         FROM (SELECT assigned_at, ready_at
                 FROM ${S}.dlv_orders
                WHERE branch_id = ? AND assigned_at IS NOT NULL AND ready_at IS NOT NULL
                  AND assigned_at >= ready_at
                ORDER BY created_at DESC LIMIT 20) t`,
      [order.branch_id],
    );
    const avgWait = Math.min(
      30,
      Math.max(0, Math.round(Number(wait.rows[0].avg))),
    );

    return addMinutes(
      from,
      settings.default_prep_minutes +
        avgWait +
        eta +
        settings.safety_margin_minutes,
    );
  }

  async history(
    trx: Trx,
    orderId: string,
    from: string | null,
    to: string,
    ctx: Pick<
      MoveContext,
      'userId' | 'settings' | 'reason' | 'latitude' | 'longitude' | 'channel'
    >,
    occurred: Date = new Date(),
  ): Promise<void> {
    const now = new Date();

    await trx('dlv_order_history')
      .withSchema(S)
      .insert({
        order_id: orderId,
        from_status: from,
        to_status: to,
        actor_user_id: ctx.userId,
        channel: ctx.channel ?? 'web',
        reason: ctx.reason ?? null,
        latitude: ctx.latitude ?? null,
        longitude: ctx.longitude ?? null,
        occurred_at: occurred,
        recorded_at: now,
        sync_lag_seconds: Math.max(
          0,
          Math.round((now.getTime() - occurred.getTime()) / 1000),
        ),
      });
  }

  /* ------------------------------ promise / address ----------------------------- */

  async adjustPromise(
    id: string,
    dto: AdjustPromiseDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (TERMINAL.includes(order.status) || !order.promised_at) {
        fail(
          'DLV_PROMISE_LOCKED',
          'The promised time can no longer be changed.',
        );
      }

      await trx('dlv_orders')
        .withSchema(S)
        .where({ id })
        .update({
          promised_at: addMinutes(order.promised_at, dto.add_minutes),
          original_promised_at: order.original_promised_at ?? order.promised_at,
          promise_adjust_reason: dto.reason,
          version: order.version + 1,
          updated_at: new Date(),
        });
      await this.history(trx, id, order.status, order.status, {
        userId: user.claims.sub,
        settings,
        reason: `PROMISE +${dto.add_minutes}min: ${dto.reason}`,
      });
    });

    this.events.emit({
      kind: 'delivery.status.changed',
      order_id: id,
      branch_id: (await this.load(id)).branch_id,
      status: 'promise_adjusted',
      driver_id: null,
      at: new Date().toISOString(),
    });

    return this.get(id, scope);
  }

  async changeAddress(
    id: string,
    dto: ChangeAddressDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);
    const current = await this.load(id);

    assertBranchInScope(scope, current.branch_id);

    if (TERMINAL.includes(current.status)) {
      fail('DLV_ADDRESS_LOCKED', 'The order is closed.');
    }

    if (['picked_up', 'out_for_delivery'].includes(current.status)) {
      const allowed = hasPermissionForBranch(
        user.authorization.assignments,
        'delivery.address.change_late',
        current.branch_id,
      );

      if (!allowed || !dto.reason) {
        throw new ForbiddenException({
          code: 'DLV_ADDRESS_LOCKED',
          message:
            'After the order left, the address needs delivery.address.change_late and a reason.',
        });
      }
    }

    const snapshot = await this.snapshotAddress(
      dto.address_id,
      dto.address,
      current.customer_id,
    );
    const resolution = await this.zones.resolve(
      {
        branch_id: current.branch_id,
        latitude: snapshot.latitude ?? undefined,
        longitude: snapshot.longitude ?? undefined,
        area: snapshot.area ?? undefined,
        order_amount: d(current.subtotal)
          .minus(current.discount_total)
          .toNumber(),
      },
      scope,
    );
    const fee = d(resolution.delivery_fee);
    const total = d(current.subtotal).minus(current.discount_total).plus(fee);

    await this.db.transaction(async (trx) => {
      await trx('dlv_orders')
        .withSchema(S)
        .where({ id })
        .update({
          address_id: snapshot.address_id,
          address: JSON.stringify(snapshot.address),
          latitude: snapshot.latitude,
          longitude: snapshot.longitude,
          zone_id: resolution.zone.id,
          zone_name: resolution.zone.name,
          delivery_fee: m4(fee),
          total_amount: m4(total),
          cash_to_collect:
            current.payment_mode === 'cod_cash' ? m4(total) : '0.0000',
          address_change_reason: dto.reason ?? null,
          version: current.version + 1,
          updated_at: new Date(),
        });
      await this.history(trx, id, current.status, current.status, {
        userId: user.claims.sub,
        settings,
        reason: `ADDRESS CHANGED${dto.reason ? `: ${dto.reason}` : ''}`,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ failure / retry / return ----------------------------- */

  async fail(
    id: string,
    dto: FailDeliveryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (!['out_for_delivery', 'picked_up'].includes(order.status)) {
        fail(
          'DLV_INVALID_TRANSITION',
          'A delivery can only fail while the order is out for delivery.',
          { current: order.status, allowed: TRANSITIONS[order.status] },
        );
      }

      await trx('dlv_attempts')
        .withSchema(S)
        .insert({
          order_id: id,
          attempt_no: order.attempt_no,
          driver_id: order.driver_id,
          reason_code: dto.reason_code,
          note: dto.note ?? null,
          latitude: dto.latitude ?? null,
          longitude: dto.longitude ?? null,
        });
      await trx('dlv_orders')
        .withSchema(S)
        .where({ id })
        .update({ failure_reason: dto.reason_code });
      await this.move(trx, order, 'failed_delivery', {
        userId: user.claims.sub,
        settings,
        reason: `${dto.reason_code}${dto.note ? `: ${dto.note}` : ''}`,
        latitude: dto.latitude,
        longitude: dto.longitude,
      });

      if (dto.reason_code === 'wrong_address' && order.address_id) {
        await trx.raw(
          `UPDATE ${S}.crm_customer_addresses
              SET notes = LEFT('[NEEDS_VERIFICATION] ' || COALESCE(notes, ''), 300)
            WHERE id = ? AND COALESCE(notes, '') NOT LIKE '[NEEDS_VERIFICATION]%'`,
          [order.address_id],
        );
      }
    });

    return this.get(id, scope);
  }

  async decide(
    id: string,
    dto: DecideFailedDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'failed_delivery') {
        fail(
          'DLV_INVALID_TRANSITION',
          'Only a failed delivery needs a decision.',
          { current: order.status, allowed: TRANSITIONS[order.status] },
        );
      }

      await trx('dlv_attempts')
        .withSchema(S)
        .where({ order_id: id, attempt_no: order.attempt_no })
        .update({
          decision: dto.decision,
          decided_by: user.claims.sub,
          decided_at: new Date(),
        });

      if (dto.decision === 'retry') {
        const canOverride = hasPermissionForBranch(
          user.authorization.assignments,
          'delivery.retry.override',
          order.branch_id,
        );

        if (order.attempt_no >= settings.max_attempts && !canOverride) {
          fail(
            'DLV_MAX_ATTEMPTS_REACHED',
            'The maximum number of attempts was reached.',
            {
              max_attempts: settings.max_attempts,
              options: ['return_to_store', 'cancel'],
            },
          );
        }

        await trx('dlv_orders')
          .withSchema(S)
          .where({ id })
          .update({ attempt_no: order.attempt_no + 1 });
        await this.move(
          trx,
          { ...order, version: order.version },
          'ready_for_dispatch',
          { userId: user.claims.sub, settings, reason: dto.note ?? 'retry' },
        );

        return;
      }

      if (dto.decision === 'return_to_store') {
        await trx('dlv_orders')
          .withSchema(S)
          .where({ id })
          .update({
            return_disposition: JSON.stringify({
              items: dto.dispositions ?? [],
              refund_required: order.payment_mode !== 'cod_cash',
              refund_amount:
                order.payment_mode === 'cod_cash'
                  ? '0.0000'
                  : order.total_amount,
            }),
          });
        await this.move(trx, order, 'returned', {
          userId: user.claims.sub,
          settings,
          reason: dto.note ?? 'returned to store',
        });

        return;
      }

      await this.move(trx, order, 'cancelled', {
        userId: user.claims.sub,
        settings,
        reason: dto.note ?? 'cancelled after failed delivery',
      });
    });

    return this.get(id, scope);
  }

  async cancel(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);
      await this.move(trx, order, 'cancelled', {
        userId: user.claims.sub,
        settings,
        reason,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ job ----------------------------- */

  async markLate(): Promise<number> {
    const settings = await loadSettings(this.db);
    const result = await this.db.raw<{ rowCount: number }>(
      `UPDATE ${S}.dlv_orders
          SET is_late = true
        WHERE is_late = false
          AND status IN ('confirmed','preparing','ready_for_dispatch','assigned','picked_up','out_for_delivery')
          AND promised_at IS NOT NULL
          AND promised_at + (? * interval '1 minute') < now()`,
      [settings.grace_minutes],
    );

    return result.rowCount;
  }
}

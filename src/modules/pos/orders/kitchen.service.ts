import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { allergiesOfCustomers } from '../../crm/preferences/customer-allergies';

import type {
  CreateStationDto,
  SetBranchSettingsDto,
  SetRouteDto,
  TicketsQueryDto,
  UpdateStationDto,
} from './dto/kitchen.dto';
import { OrderEventsService } from './order-events.service';
import { writeTicketSnapshot } from './kitchen-archive.service';
import type { OrderRow } from './orders.types';
import { PosQrNotifyService } from './pos-qr-notify.service';

const APP = 'app';

export interface StationRow {
  id: string;
  branch_id: string;
  code: string;
  name: string;
  is_active: boolean;
}

export interface RouteRow {
  id: string;
  branch_id: string;
  station_id: string;
  item_id: string | null;
  category_id: string | null;
  is_default: boolean;
}

export interface BranchSettingsRow {
  branch_id: string;
  sales_warehouse_id: string | null;
  cheque_approval_threshold: string;
  cheque_alert_days: number;
  tip_mode: string;
  qr_same_price: boolean;
}

interface TicketLine {
  line_id: string;
  order_id: string;
  daily_no: number;
  order_type: string;
  table_code: string | null;
  station_id: string | null;
  send_batch: number | null;
  name: string;
  quantity: string;
  course: number;
  notes: string | null;
  /* E3: the build-your-order picks */
  builder: unknown;
  kitchen_status: string;
  sent_at: Date | null;
  ready_at: Date | null;
  /* only used to look up the allergy warning; not returned */
  ticket_customer_id: string | null;
}

function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

@Injectable()
export class KitchenService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly events: OrderEventsService,
    private readonly qr: PosQrNotifyService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- stations and routes ---------- */

  async createStation(dto: CreateStationDto, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    try {
      const [row] = await this.db()('kds_stations')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          code: dto.code,
          name: dto.name.trim(),
        })
        .returning<StationRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'KDS_STATION_EXISTS',
          message: 'A station with this code exists in the branch.',
        });
      }

      throw error;
    }
  }

  private async station(id: string, scope: DataScope): Promise<StationRow> {
    const row = await this.db()('kds_stations')
      .withSchema(APP)
      .where({ id })
      .select<StationRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'KDS_STATION_NOT_FOUND',
        message: 'Station was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async updateStation(id: string, dto: UpdateStationDto, scope: DataScope) {
    await this.station(id, scope);

    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    const [row] = await this.db()('kds_stations')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<StationRow[]>('*');

    return row;
  }

  async listStations(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const stations = await this.db()('kds_stations')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .orderBy('code')
      .select<StationRow[]>('*');
    const routes = await this.db()('kds_station_routes')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<RouteRow[]>('*');

    return { stations, routes };
  }

  async setRoute(dto: SetRouteDto, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    const targets =
      (dto.item_id ? 1 : 0) +
      (dto.category_id ? 1 : 0) +
      (dto.is_default ? 1 : 0);

    if (targets !== 1) {
      throw new UnprocessableEntityException({
        code: 'KDS_ROUTE_TARGET',
        message: 'Send exactly one of item_id, category_id or is_default.',
      });
    }

    const station = await this.station(dto.station_id, scope);

    if (station.branch_id !== dto.branch_id || !station.is_active) {
      throw new UnprocessableEntityException({
        code: 'KDS_STATION_INVALID',
        message: 'The station is not an active station of this branch.',
      });
    }

    const where = dto.item_id
      ? { item_id: dto.item_id }
      : dto.category_id
        ? { category_id: dto.category_id }
        : { is_default: true };

    return this.db().transaction(async (trx) => {
      await trx('kds_station_routes')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id, ...where })
        .delete();

      const [row] = await trx('kds_station_routes')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          station_id: dto.station_id,
          item_id: dto.item_id ?? null,
          category_id: dto.category_id ?? null,
          is_default: dto.is_default === true,
        })
        .returning<RouteRow[]>('*');

      return row;
    });
  }

  async deleteRoute(id: string, scope: DataScope) {
    const route = await this.db()('kds_station_routes')
      .withSchema(APP)
      .where({ id })
      .select<RouteRow[]>('*')
      .first();

    if (!route) {
      throw new NotFoundException({
        code: 'KDS_ROUTE_NOT_FOUND',
        message: 'Route was not found.',
      });
    }

    assertBranchInScope(scope, route.branch_id);
    await this.db()('kds_station_routes')
      .withSchema(APP)
      .where({ id })
      .delete();

    return { id, deleted: true };
  }

  /* item first, then its menu category, then the branch default */
  async resolveStation(
    trx: Knex.Transaction,
    branchId: string,
    itemId: string,
  ): Promise<string | null> {
    const item = await trx('mnu_items')
      .withSchema(APP)
      .where({ id: itemId })
      .select<{ category_id: string | null }[]>('category_id')
      .first();
    const routes = await trx('kds_station_routes as r')
      .withSchema(APP)
      .join('kds_stations as s', 's.id', 'r.station_id')
      .where({ 'r.branch_id': branchId, 's.is_active': true })
      .select<RouteRow[]>('r.*');

    return (
      routes.find((r) => r.item_id === itemId)?.station_id ??
      routes.find(
        (r) => item?.category_id && r.category_id === item.category_id,
      )?.station_id ??
      routes.find((r) => r.is_default)?.station_id ??
      null
    );
  }

  async setBranchSettings(
    branchId: string,
    dto: SetBranchSettingsDto,
    userId: string,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    if (dto.sales_warehouse_id) {
      const warehouse = await this.db()('warehouses')
        .withSchema(APP)
        .where({ id: dto.sales_warehouse_id, branch_id: branchId })
        .select<{ id: string }[]>('id')
        .first();

      if (!warehouse) {
        throw new UnprocessableEntityException({
          code: 'POS_WAREHOUSE_INVALID',
          message: 'The warehouse does not belong to this branch.',
        });
      }
    }

    const patch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: new Date(),
    };

    if (dto.sales_warehouse_id !== undefined) {
      patch.sales_warehouse_id = dto.sales_warehouse_id;
    }

    if (dto.cheque_approval_threshold !== undefined) {
      patch.cheque_approval_threshold = dto.cheque_approval_threshold;
    }

    if (dto.cheque_alert_days !== undefined) {
      patch.cheque_alert_days = dto.cheque_alert_days;
    }

    if (dto.tip_mode !== undefined) patch.tip_mode = dto.tip_mode;
    if (dto.qr_same_price !== undefined)
      patch.qr_same_price = dto.qr_same_price;

    await this.db()('pos_branch_settings')
      .withSchema(APP)
      .insert({ branch_id: branchId, ...patch })
      .onConflict('branch_id')
      .merge(patch);

    return this.getBranchSettings(branchId, scope);
  }

  async getBranchSettings(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const row = await this.db()('pos_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<BranchSettingsRow[]>('*')
      .first();

    return (
      row ?? {
        branch_id: branchId,
        sales_warehouse_id: null,
        cheque_approval_threshold: '500.0000',
        cheque_alert_days: 3,
        tip_mode: 'individual',
        qr_same_price: true,
      }
    );
  }

  /* ---------- kitchen screen ---------- */

  async tickets(query: TicketsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const rows = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .where({ 'o.branch_id': query.branch_id, 'l.status': 'active' })
      .whereNull('l.kitchen_archived_at')
      .whereIn(
        'l.kitchen_status',
        query.status ? [query.status] : ['sent', 'ready'],
      )
      .modify((q) => {
        if (query.station_id) void q.where('l.station_id', query.station_id);
      })
      .orderBy([{ column: 'l.sent_at' }, { column: 'l.line_no' }])
      .select<TicketLine[]>(
        'l.id as line_id',
        'o.id as order_id',
        'o.daily_no',
        'o.order_type',
        't.code as table_code',
        'l.station_id',
        'l.send_batch',
        'l.name',
        'l.quantity',
        'l.course',
        'l.notes',
        'l.builder',
        'l.kitchen_status',
        'l.sent_at',
        'l.ready_at',
        'o.customer_id as ticket_customer_id',
      );
    const ids = rows.map((r) => r.line_id);
    /* FR-CRM-005: the allergies of the customer attached to the order ride on every ticket */
    const allergies = await allergiesOfCustomers(
      this.db(),
      rows.flatMap((r) => (r.ticket_customer_id ? [r.ticket_customer_id] : [])),
    );
    const modifiers = ids.length
      ? await this.db()('pos_order_line_modifiers')
          .withSchema(APP)
          .whereIn('line_id', ids)
          .select<{ line_id: string; name: string }[]>('line_id', 'name')
      : [];

    return {
      items: rows.map(({ ticket_customer_id: customerId, ...r }) => {
        const warnings = customerId ? (allergies.get(customerId) ?? []) : [];

        return {
          ...r,
          modifiers: modifiers
            .filter((m) => m.line_id === r.line_id)
            .map((m) => m.name),
          has_allergy_warning: warnings.length > 0,
          allergy_warnings: warnings,
        };
      }),
    };
  }

  /* B20: one line at a time, no "bump all" */
  async setLineStatus(
    lineId: string,
    next: 'ready' | 'served',
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const outcome = await this.db().transaction(async (trx) => {
      const found = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId })
        .select<{ order_id: string }[]>('order_id')
        .first();

      if (!found) {
        throw new NotFoundException({
          code: 'POS_LINE_NOT_FOUND',
          message: 'The line was not found.',
        });
      }

      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: found.order_id })
        .forUpdate()
        .select<OrderRow[]>('*')
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'Order was not found.',
        });
      }

      assertBranchInScope(scope, order.branch_id);

      if (
        !hasPermissionForBranch(
          user.authorization.assignments,
          'pos.kitchen.update',
          order.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot update kitchen lines in this branch.',
        });
      }

      const line = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId })
        .forUpdate()
        .select<{ status: string; kitchen_status: string; line_no: number }[]>(
          'status',
          'kitchen_status',
          'line_no',
        )
        .first();

      const allowed = next === 'ready' ? ['sent'] : ['sent', 'ready'];

      if (
        !line ||
        line.status !== 'active' ||
        !allowed.includes(line.kitchen_status)
      ) {
        throw new ConflictException({
          code: 'POS_LINE_STATUS',
          message: `The line cannot move to ${next} from ${line?.kitchen_status ?? 'its state'}.`,
        });
      }

      const now = new Date();

      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId })
        .update(
          next === 'ready'
            ? { kitchen_status: 'ready', ready_at: now }
            : {
                kitchen_status: 'served',
                served_at: now,
                ...(line.kitchen_status === 'sent' ? { ready_at: now } : {}),
              },
        );

      const active = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ order_id: order.id, status: 'active' })
        .select<{ kitchen_status: string }[]>('kitchen_status');
      const all = (s: string[]) =>
        active.every((l) => s.includes(l.kitchen_status));
      let status = order.status;

      if (['in_kitchen', 'ready', 'served'].includes(order.status)) {
        status = all(['served'])
          ? 'served'
          : all(['ready', 'served'])
            ? 'ready'
            : 'in_kitchen';
      }

      if (status !== order.status) {
        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: order.id })
          .update({ status, version: trx.raw('version + 1'), updated_at: now });
      }

      await writeTicketSnapshot(trx, lineId, next, user.claims.sub);
      await this.events.append(
        trx,
        order.id,
        next === 'ready' ? 'line_ready' : 'line_served',
        user.claims.sub,
        { line_no: line.line_no, order_status: status },
        { lineId },
      );

      return {
        line_id: lineId,
        kitchen_status: next,
        order_id: order.id,
        order_status: status,
      };
    });

    /* QR: the whole order just became ready (after commit, never throws) */
    if (next === 'ready' && outcome.order_status === 'ready') {
      await this.qr.ready(outcome.order_id);
    }

    return outcome;
  }
}

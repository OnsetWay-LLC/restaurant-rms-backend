import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { distanceMeters } from '../delivery.helpers';
import type { Point } from '../delivery.helpers';
import { first, many, S } from '../delivery.db';

import { DlvOrdersService } from './dlv-orders.service';
import type { DeliveryOrderRow } from './dlv-orders.service';
import type { AssignDto, CreateTripDto } from './dto/ops.dto';
import { ACTIVE_DRIVER_STATES } from './ops.constants';
import { fail, loadSettings, minutesBetween } from './ops.common';
import type { Trx } from './ops.common';

export interface DriverLoad {
  id: string;
  name: string;
  phone: string;
  availability_status: string;
  max_concurrent_orders: number;
  active_orders: number;
  idle_since: Date | null;
}

function pointOf(order: DeliveryOrderRow): Point | null {
  return order.latitude === null || order.longitude === null
    ? null
    : [Number(order.longitude), Number(order.latitude)];
}

@Injectable()
export class DlvDispatchService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: DlvOrdersService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* drivers of the branch with an open shift there and their load */
  private async drivers(
    db: Knex | Trx,
    branchId: string,
  ): Promise<DriverLoad[]> {
    return many<DriverLoad>(
      db
        .from(`${S}.dlv_drivers as d`)
        .join(`${S}.dlv_driver_branches as db`, 'db.driver_id', 'd.id')
        .join(`${S}.dlv_driver_shifts as sh`, 'sh.driver_id', 'd.id')
        .where('sh.status', 'open')
        .where('db.branch_id', branchId)
        .where('sh.branch_id', branchId)
        .whereNull('d.archived_at')
        .where('d.is_active', true)
        .whereIn('d.availability_status', ['available', 'on_delivery'])
        .select(
          'd.id',
          'd.name',
          'd.phone',
          'd.availability_status',
          'd.max_concurrent_orders',
          db.raw(
            `(SELECT COUNT(*)::int FROM ${S}.dlv_orders o WHERE o.driver_id = d.id AND o.status = ANY(?)) AS active_orders`,
            [ACTIVE_DRIVER_STATES],
          ),
          db.raw(
            `(SELECT MAX(o.delivered_at) FROM ${S}.dlv_orders o WHERE o.driver_id = d.id) AS idle_since`,
          ),
        ),
    );
  }

  async board(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const settings = await loadSettings(this.db);
    const ready = await many<DeliveryOrderRow>(
      this.db
        .from(`${S}.dlv_orders`)
        .select('*')
        .where({ branch_id: branchId })
        .whereIn(
          'status',
          settings.allow_early_dispatch
            ? ['confirmed', 'preparing', 'ready_for_dispatch']
            : ['ready_for_dispatch'],
        )
        .orderBy('promised_at', 'asc'),
    );

    return {
      branch_id: branchId,
      dispatch_mode: settings.dispatch_mode,
      orders: ready,
      drivers: await this.drivers(this.db, branchId),
      suggestions: this.cluster(
        ready,
        settings.batch_radius_m,
        settings.batch_window_minutes,
      ),
    };
  }

  async suggestions(branchId: string, scope: DataScope) {
    return (await this.board(branchId, scope)).suggestions;
  }

  /* orders within radius of the first one and within the time window */
  private cluster(orders: DeliveryOrderRow[], radius: number, window: number) {
    const used = new Set<string>();
    const out: {
      order_ids: string[];
      order_nos: string[];
      estimated_distance_m: number;
      trips_saved: number;
    }[] = [];

    for (const seed of orders) {
      const sp = pointOf(seed);

      if (used.has(seed.id) || !sp || !seed.promised_at) continue;

      const group = [seed];

      for (const other of orders) {
        const op = pointOf(other);

        if (
          other.id === seed.id ||
          used.has(other.id) ||
          !op ||
          !other.promised_at
        )
          continue;

        if (
          distanceMeters(sp, op) < radius &&
          Math.abs(minutesBetween(seed.promised_at, other.promised_at)) < window
        ) {
          group.push(other);
        }
      }

      if (group.length < 2) continue;

      const sequence = this.sequence(null, group);

      group.forEach((g) => used.add(g.id));
      out.push({
        order_ids: group.map((g) => g.id),
        order_nos: group.map((g) => g.order_no),
        estimated_distance_m: sequence.distance,
        trips_saved: group.length - 1,
      });
    }

    return out;
  }

  /* nearest-neighbour order of stops starting at the branch point */
  private sequence(start: Point | null, orders: DeliveryOrderRow[]) {
    const rest = [...orders];
    const ordered: DeliveryOrderRow[] = [];
    let current = start;
    let distance = 0;

    while (rest.length > 0) {
      let bestIndex = 0;
      let best = Number.MAX_VALUE;

      rest.forEach((o, i) => {
        const p = pointOf(o);
        const dist = current && p ? distanceMeters(current, p) : 0;

        if (dist < best) {
          best = dist;
          bestIndex = i;
        }
      });

      const [next] = rest.splice(bestIndex, 1);

      distance += best === Number.MAX_VALUE ? 0 : best;
      ordered.push(next);
      current = pointOf(next) ?? current;
    }

    return { ordered, distance: Math.round(distance) };
  }

  async candidates(orderId: string, scope: DataScope) {
    const order = await this.orders.load(orderId);

    assertBranchInScope(scope, order.branch_id);

    const drivers = await this.drivers(this.db, order.branch_id);
    const scored = drivers.map((dr) => {
      const free = dr.max_concurrent_orders - dr.active_orders;
      const idleMin = dr.idle_since
        ? minutesBetween(dr.idle_since, new Date())
        : null;
      const score =
        (free > 0 ? 100 : 0) + free * 10 + Math.min(idleMin ?? 0, 60) / 6;
      const reason =
        free <= 0
          ? 'At capacity'
          : dr.active_orders === 0
            ? `Free${idleMin !== null ? ` for ${idleMin} min` : ''}`
            : `${dr.active_orders} active order(s), ${free} slot(s) left`;

      return {
        ...dr,
        free_slots: free,
        score: Math.round(score * 10) / 10,
        reason,
      };
    });

    return scored.sort((a, b) => b.score - a.score);
  }

  /* ------------------------------ assign ----------------------------- */

  async assign(
    dto: AssignDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.orders.lock(trx, dto.order_id);

      assertBranchInScope(scope, order.branch_id);
      await this.assignLocked(
        trx,
        order,
        dto.driver_id,
        null,
        user.claims.sub,
        settings,
        dto,
      );
    });

    return this.orders.get(dto.order_id, scope);
  }

  private async assignLocked(
    trx: Trx,
    order: DeliveryOrderRow,
    driverId: string,
    tripId: string | null,
    userId: string,
    settings: Awaited<ReturnType<typeof loadSettings>>,
    opts: { expected_version?: number; override_capacity?: boolean },
  ): Promise<void> {
    if (order.status === 'assigned' || order.driver_id) {
      const current = order.driver_id
        ? await first<{ name: string }>(
            trx
              .from(`${S}.dlv_drivers`)
              .select('name')
              .where({ id: order.driver_id }),
          )
        : undefined;

      throw new ConflictException({
        code: 'DLV_ALREADY_ASSIGNED',
        message: 'The order is already assigned.',
        driver_id: order.driver_id,
        driver_name: current?.name ?? null,
      });
    }

    if (
      opts.expected_version !== undefined &&
      opts.expected_version !== order.version
    ) {
      throw new ConflictException({
        code: 'DLV_ORDER_VERSION_CONFLICT',
        message: 'The order was changed by someone else; reload it.',
      });
    }

    const early = ['confirmed', 'preparing'].includes(order.status);

    if (
      order.status !== 'ready_for_dispatch' &&
      !(early && settings.allow_early_dispatch)
    ) {
      fail(
        'DLV_NOT_READY_FOR_DISPATCH',
        'The order is not ready for dispatch.',
        {
          current: order.status,
        },
      );
    }

    const driver = (await this.drivers(trx, order.branch_id)).find(
      (x) => x.id === driverId,
    );

    if (!driver) {
      fail(
        'DLV_DRIVER_NOT_AVAILABLE',
        'The driver is not available at this branch (needs an open shift and an available status).',
      );
    }

    const dr = driver;

    if (
      dr.active_orders >= dr.max_concurrent_orders &&
      !opts.override_capacity
    ) {
      fail(
        'DLV_DRIVER_AT_CAPACITY',
        'The driver reached the maximum concurrent orders.',
        {
          capacity: dr.max_concurrent_orders,
        },
      );
    }

    if (early) {
      // early dispatch: skip straight to ready first so the history stays valid
      await this.orders.move(trx, order, 'ready_for_dispatch', {
        userId,
        settings,
        reason: 'early dispatch',
      });
      order = await this.orders.lock(trx, order.id);
    }

    await trx('dlv_assignments').withSchema(S).insert({
      order_id: order.id,
      driver_id: driverId,
      trip_id: tripId,
      assigned_by: userId,
    });
    await this.orders.move(trx, order, 'assigned', {
      userId,
      settings,
      driverId,
      reason: 'assigned',
    });

    if (tripId) {
      await trx('dlv_orders')
        .withSchema(S)
        .where({ id: order.id })
        .update({ trip_id: tripId });
    }
  }

  async createTrip(
    dto: CreateTripDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);
    const tripId = await this.db.transaction(async (trx) => {
      const locked: DeliveryOrderRow[] = [];

      for (const id of [...dto.order_ids].sort())
        locked.push(await this.orders.lock(trx, id));

      const branchId = locked[0].branch_id;

      assertBranchInScope(scope, branchId);

      if (locked.some((o) => o.branch_id !== branchId)) {
        fail(
          'DLV_TRIP_MIXED_BRANCHES',
          'All orders of a trip must belong to one branch.',
        );
      }

      const driver = (await this.drivers(trx, branchId)).find(
        (x) => x.id === dto.driver_id,
      );

      if (!driver)
        fail(
          'DLV_DRIVER_NOT_AVAILABLE',
          'The driver is not available at this branch.',
        );

      const dr = driver;

      if (
        dr.active_orders + locked.length > dr.max_concurrent_orders &&
        !dto.override_capacity
      ) {
        fail(
          'DLV_DRIVER_AT_CAPACITY',
          'The trip exceeds the driver capacity.',
          {
            capacity: dr.max_concurrent_orders,
            active: dr.active_orders,
          },
        );
      }

      const branch = await first<{
        latitude: string | null;
        longitude: string | null;
      }>(
        trx
          .from(`${S}.branches`)
          .select('latitude', 'longitude')
          .where({ id: branchId }),
      );
      const start: Point | null =
        branch && branch.latitude !== null && branch.longitude !== null
          ? [Number(branch.longitude), Number(branch.latitude)]
          : null;
      const seq = this.sequence(start, locked);
      const [trip] = await trx('dlv_trips')
        .withSchema(S)
        .insert({
          branch_id: branchId,
          driver_id: dto.driver_id,
          stop_order: JSON.stringify(seq.ordered.map((o) => o.id)),
          est_distance_m: seq.distance,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      for (const order of seq.ordered) {
        const fresh = await this.orders.lock(trx, order.id);

        await this.assignLocked(
          trx,
          fresh,
          dto.driver_id,
          trip.id,
          user.claims.sub,
          settings,
          {
            override_capacity: true,
          },
        );
      }

      return trip.id;
    });

    const trip = await first<Record<string, unknown>>(
      this.db.from(`${S}.dlv_trips`).select('*').where({ id: tripId }),
    );

    return trip;
  }

  /* the driver (or the dispatcher for him) refuses the assignment */
  async reject(
    orderId: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.orders.lock(trx, orderId);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'assigned') {
        fail(
          'DLV_INVALID_TRANSITION',
          'Only an assigned order can be rejected.',
          {
            current: order.status,
          },
        );
      }

      await trx('dlv_assignments')
        .withSchema(S)
        .where({ order_id: orderId, status: 'active' })
        .update({
          status: 'rejected',
          rejected_at: new Date(),
          reject_reason: reason,
        });
      await this.orders.move(trx, order, 'ready_for_dispatch', {
        userId: user.claims.sub,
        settings,
        reason: `driver rejected: ${reason}`,
      });
      await trx('dlv_orders')
        .withSchema(S)
        .where({ id: orderId })
        .update({ rejected_by_driver: true });
      if (order.driver_id)
        await this.orders.refreshDriver(trx, order.driver_id);
    });

    return this.orders.get(orderId, scope);
  }

  async unassign(
    orderId: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.orders.lock(trx, orderId);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'assigned') {
        fail(
          'DLV_INVALID_TRANSITION',
          'Only an assigned order can be unassigned.',
          {
            current: order.status,
          },
        );
      }

      await trx('dlv_assignments')
        .withSchema(S)
        .where({ order_id: orderId, status: 'active' })
        .update({ status: 'released', released_at: new Date() });
      await this.orders.move(trx, order, 'ready_for_dispatch', {
        userId: user.claims.sub,
        settings,
        reason: `unassigned: ${reason}`,
      });
      if (order.driver_id)
        await this.orders.refreshDriver(trx, order.driver_id);
    });

    return this.orders.get(orderId, scope);
  }

  async trip(id: string) {
    const trip = await first<Record<string, unknown>>(
      this.db.from(`${S}.dlv_trips`).select('*').where({ id }),
    );

    if (!trip) {
      throw new NotFoundException({
        code: 'DLV_TRIP_NOT_FOUND',
        message: 'Trip was not found.',
      });
    }

    return trip;
  }
}

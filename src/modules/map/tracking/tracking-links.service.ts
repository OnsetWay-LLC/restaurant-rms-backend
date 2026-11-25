import { GoneException, Injectable, NotFoundException } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { estimateCell, isValidPoint } from '../geo.util';
import {
  APP,
  TRACKING_LIVE_STATUSES,
  TRACKING_TERMINAL_STATUSES,
  isUnique,
  newToken,
} from '../map.constants';
import type { TrackingLinkRow } from '../map.types';
import { MapSettingsService } from '../settings/map-settings.service';

import { TrackingService } from './tracking.service';

export interface TrackingLinkInput {
  delivery_order_id: string;
  branch_id: string;
  driver_id?: string | null;
  order_ref?: string | null;
  status?: string;
  dest_lat?: number | null;
  dest_lng?: number | null;
}

export interface TrackingLinkView {
  delivery_order_id: string;
  token: string;
  path: string;
  api_path: string;
  url: string | null;
  status: string;
  expires_at: Date;
  ends_at: Date | null;
}

export interface PublicTracking {
  order_ref: string | null;
  status: string;
  status_label: string;
  finished: boolean;
  driver: {
    first_name: string;
    vehicle_type: string | null;
    location: {
      lat: number;
      lng: number;
      heading: number | null;
      updated_at: string;
      stale: boolean;
    } | null;
  } | null;
  destination: { lat: number; lng: number } | null;
  eta: { minutes: number; distance_km: number } | null;
  link_expires_at: string;
}

const STATUS_LABELS: Record<string, string> = {
  pending: 'Order received',
  confirmed: 'Order confirmed',
  preparing: 'Being prepared',
  ready: 'Ready for pickup',
  assigned: 'Driver assigned',
  picked_up: 'Picked up',
  out_for_delivery: 'On the way',
  on_the_way: 'On the way',
  arrived: 'Driver arrived',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  failed: 'Delivery failed',
  returned: 'Returned',
};

function publicBase(): string {
  return (process.env.MAP_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
}

/*
 * FR-MAP-013 / BR-MAP-06 — the public customer tracking link. The token is
 * random (no JWT). The link is valid while the delivery is active and for
 * `tracking_link_ttl_minutes` (default 60) after it is delivered / cancelled;
 * a hard cap `tracking_link_max_hours` also applies. Delivery orders are
 * referenced only by uuid; the delivery module pushes status changes in via
 * update() / closeForOrder().
 */
@Injectable()
export class TrackingLinksService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MapSettingsService,
    private readonly tracking: TrackingService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  describe(link: TrackingLinkRow): TrackingLinkView {
    const base = publicBase();

    return {
      delivery_order_id: link.delivery_order_id,
      token: link.token,
      path: `/track/${link.token}`,
      api_path: `/api/v1/public/map/track/${link.token}`,
      url: base ? `${base}/track/${link.token}` : null,
      status: link.status,
      expires_at: link.expires_at,
      ends_at: link.ends_at,
    };
  }

  private async byOrder(orderId: string): Promise<TrackingLinkRow | undefined> {
    return this.db()('map_tracking_links')
      .withSchema(APP)
      .where({ delivery_order_id: orderId })
      .select<TrackingLinkRow[]>('*')
      .first();
  }

  /* idempotent per delivery order */
  async create(
    input: TrackingLinkInput,
    userId: string | null,
    scope?: DataScope,
  ): Promise<TrackingLinkView> {
    if (scope) assertBranchInScope(scope, input.branch_id);

    const existing = await this.byOrder(input.delivery_order_id);

    if (existing) {
      return this.describe(await this.apply(existing, input));
    }

    const s = await this.settings.get();
    const hasDest =
      input.dest_lat != null &&
      input.dest_lng != null &&
      isValidPoint(input.dest_lat, input.dest_lng);

    try {
      const [row] = await this.db()('map_tracking_links')
        .withSchema(APP)
        .insert({
          token: newToken(16),
          delivery_order_id: input.delivery_order_id,
          branch_id: input.branch_id,
          driver_id: input.driver_id ?? null,
          order_ref: input.order_ref ?? null,
          status: input.status ?? 'pending',
          dest_lat: hasDest ? input.dest_lat : null,
          dest_lng: hasDest ? input.dest_lng : null,
          expires_at: new Date(
            Date.now() + s.tracking_link_max_hours * 3_600_000,
          ),
          created_by: userId,
        })
        .returning<TrackingLinkRow[]>('*');

      return this.describe(row);
    } catch (error) {
      if (isUnique(error)) {
        const raced = await this.byOrder(input.delivery_order_id);

        if (raced) return this.describe(raced);
      }

      throw error;
    }
  }

  /* applies a patch from the delivery module to an existing link */
  private async apply(
    link: TrackingLinkRow,
    patch: Partial<TrackingLinkInput>,
  ): Promise<TrackingLinkRow> {
    const update: Record<string, unknown> = {};

    if (patch.driver_id !== undefined) update.driver_id = patch.driver_id;
    if (patch.order_ref !== undefined) update.order_ref = patch.order_ref;

    if (
      patch.dest_lat != null &&
      patch.dest_lng != null &&
      isValidPoint(patch.dest_lat, patch.dest_lng)
    ) {
      update.dest_lat = patch.dest_lat;
      update.dest_lng = patch.dest_lng;
    }

    if (patch.status !== undefined) {
      update.status = patch.status;

      if (
        TRACKING_TERMINAL_STATUSES.includes(patch.status) &&
        link.ends_at === null
      ) {
        const s = await this.settings.get();

        update.ends_at = new Date(
          Date.now() + s.tracking_link_ttl_minutes * 60_000,
        );
      }
    }

    if (Object.keys(update).length === 0) return link;

    const [row] = await this.db()('map_tracking_links')
      .withSchema(APP)
      .where({ id: link.id })
      .update(update)
      .returning<TrackingLinkRow[]>('*');

    return row;
  }

  async update(
    deliveryOrderId: string,
    patch: Partial<TrackingLinkInput>,
    scope?: DataScope,
  ): Promise<TrackingLinkView> {
    const link = await this.byOrder(deliveryOrderId);

    if (!link) {
      throw new NotFoundException({
        code: 'MAP_TRACKING_LINK_NOT_FOUND',
        message: 'No tracking link exists for this delivery order.',
      });
    }

    if (scope) assertBranchInScope(scope, link.branch_id);

    return this.describe(await this.apply(link, patch));
  }

  /* called by the delivery module when the order is delivered / cancelled */
  async closeForOrder(
    deliveryOrderId: string,
    terminalStatus: string,
    scope?: DataScope,
  ): Promise<TrackingLinkView> {
    return this.update(deliveryOrderId, { status: terminalStatus }, scope);
  }

  async forOrder(
    deliveryOrderId: string,
    scope: DataScope,
  ): Promise<TrackingLinkView> {
    const link = await this.byOrder(deliveryOrderId);

    if (!link) {
      throw new NotFoundException({
        code: 'MAP_TRACKING_LINK_NOT_FOUND',
        message: 'No tracking link exists for this delivery order.',
      });
    }

    assertBranchInScope(scope, link.branch_id);

    return this.describe(link);
  }

  /* ---------- public ---------- */

  private async validByToken(token: string): Promise<TrackingLinkRow> {
    const link = await this.db()('map_tracking_links')
      .withSchema(APP)
      .where({ token })
      .select<TrackingLinkRow[]>('*')
      .first();

    if (!link) {
      throw new NotFoundException({
        code: 'MAP_TRACKING_LINK_NOT_FOUND',
        message: 'This tracking link is not valid.',
      });
    }

    const now = Date.now();

    if (
      link.expires_at.getTime() <= now ||
      (link.ends_at !== null && link.ends_at.getTime() <= now)
    ) {
      throw new GoneException({
        code: 'MAP_TRACKING_LINK_EXPIRED',
        message: 'This tracking link has expired.',
      });
    }

    return link;
  }

  async publicView(token: string): Promise<PublicTracking> {
    const link = await this.validByToken(token);
    const s = await this.settings.get();
    const finished = TRACKING_TERMINAL_STATUSES.includes(link.status);
    const live = TRACKING_LIVE_STATUSES.includes(link.status);
    const dest =
      link.dest_lat !== null && link.dest_lng !== null
        ? { lat: Number(link.dest_lat), lng: Number(link.dest_lng) }
        : null;
    let driver: PublicTracking['driver'] = null;
    let eta: PublicTracking['eta'] = null;

    if (link.driver_id) {
      const row = await this.db()('dlv_drivers')
        .withSchema(APP)
        .where({ id: link.driver_id })
        .select<{ name: string; vehicle_type: string | null }[]>(
          'name',
          'vehicle_type',
        )
        .first();
      const last =
        live && !finished
          ? await this.tracking.lastOf(link.driver_id, 10 * 60)
          : undefined;

      /* only this order's driver is ever returned: no ids, no phone */
      driver = {
        first_name: (row?.name ?? '').trim().split(/\s+/)[0] || 'Driver',
        vehicle_type: row?.vehicle_type ?? null,
        location: last
          ? {
              lat: Number(last.lat),
              lng: Number(last.lng),
              heading: last.heading === null ? null : Number(last.heading),
              updated_at: last.recorded_at.toISOString(),
              stale:
                Date.now() - last.recorded_at.getTime() >
                s.stale_after_seconds * 1000,
            }
          : null,
      };

      if (last && dest) {
        const cell = estimateCell(
          { lat: Number(last.lat), lng: Number(last.lng) },
          dest,
          'driving',
          Number(s.detour_factor),
          Number(s.avg_speed_kmh),
        );

        eta = {
          minutes: Math.max(1, Math.ceil(cell.duration_s / 60)),
          distance_km: Math.round(cell.distance_m / 10) / 100,
        };
      }
    }

    return {
      order_ref: link.order_ref,
      status: link.status,
      status_label: STATUS_LABELS[link.status] ?? link.status,
      finished,
      driver,
      destination: dest,
      eta,
      link_expires_at: (link.ends_at ?? link.expires_at).toISOString(),
    };
  }
}

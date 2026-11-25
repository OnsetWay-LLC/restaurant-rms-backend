import {
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Subscription } from 'rxjs';

import { DatabaseService } from '../../../database/database.service';
import { MapAddressesService } from '../../map/addresses/map-addresses.service';
import { GeocodeService } from '../../map/geocode/geocode.service';
import { PodService } from '../../map/pod/pod.service';
import { TrackingLinksService } from '../../map/tracking/tracking-links.service';
import { first, S } from '../delivery.db';

import { DlvEventsService } from './ops.common';
import type { DlvStatusEvent } from './ops.common';

interface OrderMapRow {
  id: string;
  branch_id: string;
  order_no: string;
  latitude: string | null;
  longitude: string | null;
  driver_id: string | null;
  created_by: string | null;
}

/* only these map rules may stop a delivery operation; anything else is logged */
const BLOCKING_CODES = ['MAP_ADDRESS_NOT_GEOCODABLE', 'MAP_POD_REQUIRED'];

/* delivery status -> tracking link status (undefined = nothing to tell the map) */
const LINK_STATUS: Record<string, string> = {
  assigned: 'assigned',
  ready_for_dispatch: 'pending',
  picked_up: 'picked_up',
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
  cancelled: 'cancelled',
  failed_delivery: 'failed',
  returned: 'returned',
};

function codeOf(error: unknown): string | null {
  if (!(error instanceof HttpException)) return null;

  const body = error.getResponse();

  if (typeof body === 'object' && body !== null && 'code' in body) {
    const code = (body as { code?: unknown }).code;

    return typeof code === 'string' ? code : null;
  }

  return null;
}

/*
 * The only place where the delivery ops module talks to the MAP module.
 * Blocking rules (address not geocodable, proof of delivery missing) are
 * rethrown; every other failure is logged and the delivery goes on.
 * Tracking-link status follows the in-process status events, so assign,
 * unassign, pickup, delivered, cancelled, failed and returned all reach the
 * map without touching each call site.
 */
@Injectable()
export class DlvMapBridge implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DlvMapBridge.name);
  private readonly chains = new Map<string, Promise<void>>();
  private sub: Subscription | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly events: DlvEventsService,
    private readonly addresses: MapAddressesService,
    private readonly geocode: GeocodeService,
    private readonly links: TrackingLinksService,
    private readonly pod: PodService,
  ) {}

  onModuleInit(): void {
    this.sub = this.events.events$.subscribe((event) => {
      this.handle(event);
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
    this.sub = null;
  }

  /* ------------------------------ create ----------------------------- */

  /*
   * Validates the destination of a new order. Coordinates are checked;
   * a saved or typed address without coordinates is geocoded from its text.
   * Throws MAP_ADDRESS_NOT_GEOCODABLE (422) when the map positively cannot
   * place it; an outage of the map provider lets the order through.
   */
  async resolveDestination(input: {
    address: Record<string, unknown>;
    latitude: number | null;
    longitude: number | null;
  }): Promise<{ latitude: number | null; longitude: number | null }> {
    if (input.latitude !== null && input.longitude !== null) {
      // throws MAP_ADDRESS_NOT_GEOCODABLE for out-of-range values
      this.addresses.assertCoordinates(input.latitude, input.longitude);

      return { latitude: input.latitude, longitude: input.longitude };
    }

    const text = ['line1', 'building', 'area', 'city']
      .map((k) => input.address[k])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .join(', ');

    try {
      const res = await this.geocode.geocode(text, undefined, 1);
      const hit = res.results[0] as { lat: number; lng: number } | undefined;

      if (hit) return { latitude: hit.lat, longitude: hit.lng };

      if (res.limited) {
        // quota / outage: nothing can be said about the address
        return { latitude: null, longitude: null };
      }
    } catch (error) {
      this.logger.warn(
        `geocode failed, order continues without coordinates: ${String(error)}`,
      );

      return { latitude: null, longitude: null };
    }

    throw new UnprocessableEntityException({
      code: 'MAP_ADDRESS_NOT_GEOCODABLE',
      message:
        'The delivery address could not be located; pick the location on the map or correct the address.',
    });
  }

  /* after the order is committed: public tracking link (idempotent) */
  async onCreated(orderId: string): Promise<void> {
    try {
      const order = await this.loadOrder(orderId);

      if (!order) return;

      await this.links.create(
        {
          delivery_order_id: order.id,
          branch_id: order.branch_id,
          order_ref: order.order_no,
          dest_lat: order.latitude === null ? null : Number(order.latitude),
          dest_lng: order.longitude === null ? null : Number(order.longitude),
        },
        order.created_by,
      );
    } catch (error) {
      this.logger.warn(
        `tracking link not created for ${orderId}: ${String(error)}`,
      );
    }
  }

  /* ------------------------------ delivered ----------------------------- */

  /* before `delivered`: BR-MAP-07, rethrows MAP_POD_REQUIRED only */
  async assertProof(orderId: string, branchId: string): Promise<void> {
    try {
      await this.pod.assertProofSatisfied(orderId, branchId);
    } catch (error) {
      const code = codeOf(error);

      if (code !== null && BLOCKING_CODES.includes(code)) throw error;

      this.logger.warn(`POD check skipped for ${orderId}: ${String(error)}`);
    }
  }

  /* ------------------------------ status sync ----------------------------- */

  private handle(event: DlvStatusEvent): void {
    if (event.kind !== 'delivery.status.changed') return;

    const status = LINK_STATUS[event.status] as string | undefined;

    if (!status) return;

    const driverId =
      event.status === 'assigned'
        ? event.driver_id
        : event.status === 'ready_for_dispatch'
          ? null
          : undefined;

    this.enqueue(event.order_id, async () => {
      try {
        await this.links.update(event.order_id, {
          status,
          ...(driverId !== undefined ? { driver_id: driverId } : {}),
        });
      } catch (error) {
        if (codeOf(error) !== 'MAP_TRACKING_LINK_NOT_FOUND') throw error;

        // order created before the wiring existed: create the link now
        const order = await this.loadOrder(event.order_id);

        if (!order) return;

        await this.links.create(
          {
            delivery_order_id: order.id,
            branch_id: order.branch_id,
            order_ref: order.order_no,
            driver_id: driverId === undefined ? order.driver_id : driverId,
            status,
            dest_lat: order.latitude === null ? null : Number(order.latitude),
            dest_lng: order.longitude === null ? null : Number(order.longitude),
          },
          order.created_by,
        );
      }
    });
  }

  /* one chain per order so statuses reach the map in the order they happened */
  private enqueue(orderId: string, job: () => Promise<void>): void {
    const prev = this.chains.get(orderId) ?? Promise.resolve();
    const next: Promise<void> = prev
      .then(job)
      .catch((error: unknown) => {
        this.logger.warn(
          `tracking sync failed for ${orderId}: ${String(error)}`,
        );
      })
      .finally(() => {
        if (this.chains.get(orderId) === next) this.chains.delete(orderId);
      });

    this.chains.set(orderId, next);
  }

  private async loadOrder(orderId: string): Promise<OrderMapRow | undefined> {
    return first<OrderMapRow>(
      this.databaseService
        .getConnection()
        .from(`${S}.dlv_orders`)
        .select(
          'id',
          'branch_id',
          'order_no',
          'latitude',
          'longitude',
          'driver_id',
          'created_by',
        )
        .where({ id: orderId }),
    );
  }
}

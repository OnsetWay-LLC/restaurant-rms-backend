import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { distanceMeters, shapeContains } from '../delivery/delivery.helpers';
import type {
  GeoPolygon,
  Point,
  ZoneShape,
} from '../delivery/delivery.helpers';

import { DrcSettingsService } from './drc-settings.service';
import { APP, money } from './drc.constants';
import type { BranchLite } from './drc.types';

interface ZoneLite {
  id: string;
  name: string;
  zone_type: 'polygon' | 'radius' | 'named_area';
  boundary: GeoPolygon | null;
  radius_m: number | null;
  areas_normalized: string[];
  fee_mode: 'fixed' | 'tiered';
  base_fee: string;
  fee_tiers: { up_to: number | null; fee: string | number }[];
  min_order_amount: string;
  eta_minutes: number | null;
  priority: number;
}

export interface ZoneHit {
  zone_id: string;
  zone_name: string;
  delivery_fee: string;
  eta_minutes: number | null;
  min_order_amount: string;
}

export interface BranchCoverage {
  code: string;
  name: string;
  distance_m: number | null;
  covered: boolean;
  delivery_fee: string | null;
  eta_minutes: number | null;
  min_order_amount: string | null;
  zone_name: string | null;
  /* D19: the branch's minimum preparation time */
  prep_minutes: number;
}

/*
 * FR-DRC-006 (BR-DRC-04): which branch delivers to a point, which is the
 * nearest, and a pickup fallback when nobody delivers there. Reads
 * dlv_zones directly (polygon / radius zones) with the delivery module's own
 * geometry helpers; named areas need an area name and are not used for
 * a coordinate lookup.
 */
@Injectable()
export class DrcCoverageService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private feeOf(zone: ZoneLite, amount: number | undefined): string {
    if (zone.fee_mode === 'fixed' || amount === undefined) {
      return money(zone.base_fee);
    }

    const tier = zone.fee_tiers.find(
      (t) => t.up_to === null || amount < t.up_to,
    );

    return money(tier?.fee ?? zone.base_fee);
  }

  /* the zone of the branch that contains the point, highest priority first; null = outside */
  async resolveZone(
    branch: BranchLite,
    latitude: number,
    longitude: number,
    orderAmount?: number,
  ): Promise<ZoneHit | null> {
    const zones = await this.db()('dlv_zones')
      .withSchema(APP)
      .where({ branch_id: branch.id, is_active: true })
      .whereNull('archived_at')
      .orderBy([
        { column: 'priority', order: 'desc' },
        { column: 'created_at' },
      ])
      .select<ZoneLite[]>(
        'id',
        'name',
        'zone_type',
        'boundary',
        'radius_m',
        'areas_normalized',
        'fee_mode',
        'base_fee',
        'fee_tiers',
        'min_order_amount',
        'eta_minutes',
        'priority',
      );
    const center: Point | null =
      branch.latitude !== null && branch.longitude !== null
        ? [Number(branch.longitude), Number(branch.latitude)]
        : null;
    const point: Point = [longitude, latitude];

    for (const zone of zones) {
      if (zone.zone_type === 'named_area') continue;

      const shape: ZoneShape = {
        zone_type: zone.zone_type,
        boundary: zone.boundary,
        radius_m: zone.radius_m,
        center,
      };

      if (shapeContains(shape, point)) {
        return {
          zone_id: zone.id,
          zone_name: zone.name,
          delivery_fee: this.feeOf(zone, orderAmount),
          eta_minutes: zone.eta_minutes,
          min_order_amount: money(new Decimal(zone.min_order_amount)),
        };
      }
    }

    return null;
  }

  private async onlineBranches(): Promise<BranchLite[]> {
    return this.db()('branches as b')
      .withSchema(APP)
      .join('drc_branch_settings as s', 's.branch_id', 'b.id')
      .where({ 'b.status': 'active', 's.online_enabled': true })
      .select<BranchLite[]>(
        'b.id',
        'b.code',
        'b.name',
        'b.status',
        'b.currency_code',
        'b.timezone_code',
        'b.country_code',
        'b.sales_channels',
        'b.latitude',
        'b.longitude',
      );
  }

  /* the public list of branches that take online orders */
  async branches() {
    const rows = await this.onlineBranches();
    const out: Record<string, unknown>[] = [];

    for (const branch of rows) {
      const s = await this.settings.get(branch.id);

      out.push({
        code: branch.code,
        name: branch.name,
        latitude: branch.latitude,
        longitude: branch.longitude,
        currency_code: branch.currency_code,
        prep_minutes: s.min_prep_minutes,
        accepts: {
          delivery: s.accept_delivery,
          pickup: s.accept_pickup,
          dine_in: s.accept_dine_in,
          scheduled: s.accept_scheduled,
        },
      });
    }

    return out;
  }

  /* coverage of every online branch (or one) for a point */
  async check(
    latitude: number,
    longitude: number,
    orderAmount?: number,
    code?: string,
  ) {
    let branches = await this.onlineBranches();

    if (code)
      branches = branches.filter(
        (b) => b.code.toLowerCase() === code.toLowerCase(),
      );

    const point: Point = [longitude, latitude];
    const list: BranchCoverage[] = [];

    for (const branch of branches) {
      const s = await this.settings.get(branch.id);
      const distance =
        branch.latitude !== null && branch.longitude !== null
          ? Math.round(
              distanceMeters(
                [Number(branch.longitude), Number(branch.latitude)],
                point,
              ),
            )
          : null;
      const hit = s.accept_delivery
        ? await this.resolveZone(branch, latitude, longitude, orderAmount)
        : null;

      list.push({
        code: branch.code,
        name: branch.name,
        distance_m: distance,
        covered: hit !== null,
        delivery_fee: hit?.delivery_fee ?? null,
        eta_minutes: hit?.eta_minutes ?? null,
        min_order_amount: hit?.min_order_amount ?? null,
        zone_name: hit?.zone_name ?? null,
        prep_minutes: s.min_prep_minutes,
      });
    }

    const byDistance = [...list].sort(
      (a, b) =>
        (a.distance_m ?? Number.MAX_SAFE_INTEGER) -
        (b.distance_m ?? Number.MAX_SAFE_INTEGER),
    );
    const covering = byDistance.filter((b) => b.covered);
    const nearest = byDistance[0] ?? null;

    return {
      latitude,
      longitude,
      covered: covering.length > 0,
      /* the nearest branch that DELIVERS to the point */
      branch: covering[0] ?? null,
      /* BR-DRC-04: nobody delivers there -> offer pickup at the nearest branch */
      fallback:
        covering.length === 0 && nearest
          ? { type: 'pickup', branch: nearest }
          : null,
      branches: byDistance,
    };
  }

  async nearest(latitude: number, longitude: number) {
    const all = await this.check(latitude, longitude);

    return { nearest: all.branches[0] ?? null, branches: all.branches };
  }
}

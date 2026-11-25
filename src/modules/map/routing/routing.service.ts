import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import {
  estimateMatrix,
  isValidPoint,
  optimizeOrder,
  roundTo,
} from '../geo.util';
import { APP } from '../map.constants';
import type { TravelMode } from '../map.constants';
import type { GeoPoint, MatrixCell } from '../map.types';
import {
  MapProviderError,
  MapProviderService,
} from '../providers/map-provider.service';
import { MapSettingsService } from '../settings/map-settings.service';

export const MAX_ROUTE_STOPS = 25;

export interface MatrixRow {
  destination: GeoPoint;
  distance_m: number;
  distance_km: number;
  duration_s: number;
  duration_min: number;
}

export interface DistanceMatrixResponse {
  origin: GeoPoint;
  travel_mode: TravelMode;
  rows: MatrixRow[];
  /* true when no provider answered and the haversine estimate was used */
  estimated: boolean;
  provider: string | null;
}

export interface RouteStopInput extends GeoPoint {
  ref?: string;
  service_minutes?: number;
}

export interface RouteStopResult {
  sequence: number;
  ref: string | null;
  lat: number;
  lng: number;
  leg_distance_m: number;
  leg_duration_s: number;
  eta_at: string;
  cumulative_distance_m: number;
}

export interface OptimizedRoute {
  trip_id: string | null;
  travel_mode: TravelMode;
  advisory: true;
  fixed_order: boolean;
  origin: GeoPoint;
  return_to_origin: boolean;
  stops: RouteStopResult[];
  return_leg: { distance_m: number; duration_s: number } | null;
  total_distance_m: number;
  total_duration_s: number;
  estimated: boolean;
  provider: string | null;
  computed_at: string;
}

interface RouteRow {
  payload: OptimizedRoute;
}

function checkPoint(p: GeoPoint, what: string): void {
  if (!isValidPoint(p.lat, p.lng)) {
    throw new UnprocessableEntityException({
      code: 'MAP_INVALID_COORDINATES',
      message: `${what} has invalid coordinates.`,
    });
  }
}

/*
 * FR-MAP-009 distance and ETA, FR-MAP-010 multi-stop ordering (advisory,
 * BR-MAP-10). When every provider fails the haversine estimate is returned
 * and flagged `estimated: true` (the operation is never refused).
 */
@Injectable()
export class RoutingService {
  constructor(
    private readonly providers: MapProviderService,
    private readonly settings: MapSettingsService,
    private readonly databaseService: DatabaseService,
  ) {}

  private async matrix(
    origins: GeoPoint[],
    destinations: GeoPoint[],
    mode: TravelMode,
  ): Promise<{
    cells: MatrixCell[][];
    estimated: boolean;
    provider: string | null;
  }> {
    try {
      const call = await this.providers.execute('matrix', (p) =>
        p.distanceMatrix(origins, destinations, mode),
      );

      return { cells: call.value, estimated: false, provider: call.provider };
    } catch (error) {
      if (!(error instanceof MapProviderError)) throw error;

      const s = await this.settings.get();

      return {
        cells: estimateMatrix(
          origins,
          destinations,
          mode,
          Number(s.detour_factor),
          mode === 'driving' ? Number(s.avg_speed_kmh) : undefined,
        ),
        estimated: true,
        provider: null,
      };
    }
  }

  async distanceMatrix(
    origin: GeoPoint,
    destinations: GeoPoint[],
    mode: TravelMode = 'driving',
  ): Promise<DistanceMatrixResponse> {
    checkPoint(origin, 'origin');
    destinations.forEach((d, i) => checkPoint(d, `destination ${i + 1}`));

    const m = await this.matrix([origin], destinations, mode);

    return {
      origin,
      travel_mode: mode,
      rows: destinations.map((d, i) => ({
        destination: d,
        distance_m: m.cells[0][i].distance_m,
        distance_km: roundTo(m.cells[0][i].distance_m / 1000, 2),
        duration_s: m.cells[0][i].duration_s,
        duration_min: Math.ceil(m.cells[0][i].duration_s / 60),
      })),
      estimated: m.estimated,
      provider: m.provider,
    };
  }

  /* a single from -> to ETA; other modules inject this */
  async eta(
    from: GeoPoint,
    to: GeoPoint,
    mode: TravelMode = 'driving',
  ): Promise<{ distance_m: number; duration_s: number; estimated: boolean }> {
    const r = await this.distanceMatrix(from, [to], mode);

    return {
      distance_m: r.rows[0].distance_m,
      duration_s: r.rows[0].duration_s,
      estimated: r.estimated,
    };
  }

  async optimize(
    input: {
      origin: GeoPoint;
      stops: RouteStopInput[];
      return_to_origin?: boolean;
      fixed_order?: boolean;
      travel_mode?: TravelMode;
      start_at?: string;
      trip_id?: string;
    },
    userId: string | null,
  ): Promise<OptimizedRoute> {
    const mode = input.travel_mode ?? 'driving';
    const returnToOrigin = input.return_to_origin ?? false;
    const fixed = input.fixed_order ?? false;

    if (input.stops.length === 0) {
      throw new UnprocessableEntityException({
        code: 'MAP_NO_STOPS',
        message: 'At least one stop is required.',
      });
    }

    if (input.stops.length > MAX_ROUTE_STOPS) {
      throw new UnprocessableEntityException({
        code: 'MAP_TOO_MANY_STOPS',
        message: `A route can have at most ${MAX_ROUTE_STOPS} stops.`,
      });
    }

    checkPoint(input.origin, 'origin');
    input.stops.forEach((s, i) => checkPoint(s, `stop ${i + 1}`));

    const points: GeoPoint[] = [input.origin, ...input.stops];
    const m = await this.matrix(points, points, mode);
    const order = fixed
      ? input.stops.map((_s, i) => i + 1)
      : optimizeOrder(m.cells, returnToOrigin).order;
    const startMs = input.start_at
      ? new Date(input.start_at).getTime()
      : Date.now();
    let clock = Number.isFinite(startMs) ? startMs : Date.now();
    let prev = 0;
    let totalDistance = 0;
    let totalDuration = 0;
    const stops: RouteStopResult[] = [];

    order.forEach((idx, seq) => {
      const stop = input.stops[idx - 1];
      const cell = m.cells[prev][idx];
      const service = (stop.service_minutes ?? 3) * 60;

      clock += cell.duration_s * 1000;
      totalDistance += cell.distance_m;
      totalDuration += cell.duration_s + service;
      stops.push({
        sequence: seq + 1,
        ref: stop.ref ?? null,
        lat: stop.lat,
        lng: stop.lng,
        leg_distance_m: cell.distance_m,
        leg_duration_s: cell.duration_s,
        eta_at: new Date(clock).toISOString(),
        cumulative_distance_m: totalDistance,
      });
      clock += service * 1000;
      prev = idx;
    });

    let returnLeg: { distance_m: number; duration_s: number } | null = null;

    if (returnToOrigin) {
      const back = m.cells[prev][0];

      returnLeg = { distance_m: back.distance_m, duration_s: back.duration_s };
      totalDistance += back.distance_m;
      totalDuration += back.duration_s;
    }

    const route: OptimizedRoute = {
      trip_id: input.trip_id ?? null,
      travel_mode: mode,
      advisory: true,
      fixed_order: fixed,
      origin: input.origin,
      return_to_origin: returnToOrigin,
      stops,
      return_leg: returnLeg,
      total_distance_m: totalDistance,
      total_duration_s: totalDuration,
      estimated: m.estimated,
      provider: m.provider,
      computed_at: new Date().toISOString(),
    };

    await this.databaseService
      .getConnection()('map_routes')
      .withSchema(APP)
      .insert({
        trip_id: input.trip_id ?? null,
        payload: JSON.stringify(route),
        provider: m.provider,
        estimated: m.estimated,
        created_by: userId,
      });

    return route;
  }

  async latestForTrip(tripId: string): Promise<OptimizedRoute> {
    const row = await this.databaseService
      .getConnection()('map_routes')
      .withSchema(APP)
      .where({ trip_id: tripId })
      .orderBy('created_at', 'desc')
      .select<RouteRow[]>('payload')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MAP_ROUTE_NOT_FOUND',
        message: 'No route was computed for this trip.',
      });
    }

    return row.payload;
  }
}

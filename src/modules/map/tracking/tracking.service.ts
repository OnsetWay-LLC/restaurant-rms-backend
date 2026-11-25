import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import {
  Subject,
  concat,
  filter,
  from,
  interval,
  map,
  merge,
  mergeMap,
} from 'rxjs';
import type { Observable } from 'rxjs';

import type { DataScope } from '../../../auth/authorization/data-scope';
import {
  applyBranchScope,
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { haversineM, isValidPoint, roundTo, thin } from '../geo.util';
import { APP } from '../map.constants';
import type { DriverLocationRow } from '../map.types';
import { MapSettingsService } from '../settings/map-settings.service';

export interface PingInput {
  driver_id: string;
  client_generated_id: string;
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
  accuracy_m?: number;
  recorded_at?: string;
  delivery_order_id?: string;
}

export interface LiveLocation {
  driver_id: string;
  driver_name: string | null;
  branch_id: string | null;
  delivery_order_id: string | null;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  accuracy_m: number | null;
  recorded_at: string;
  age_seconds: number;
  stale: boolean;
}

export interface PingResult {
  id: string;
  duplicate: boolean;
  recorded_at: string;
}

export interface BatchResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; code: string }[];
}

interface DriverRow {
  id: string;
  name: string;
  is_active: boolean;
  availability_status: string;
}

interface ShiftRow {
  branch_id: string;
}

interface LiveRow {
  driver_id: string;
  driver_name: string | null;
  branch_id: string | null;
  delivery_order_id: string | null;
  lat: string;
  lng: string;
  heading: string | null;
  speed_kmh: string | null;
  accuracy_m: string | null;
  recorded_at: Date;
}

interface EventPayload {
  driver_id: string;
  driver_name: string | null;
  branch_id: string | null;
  delivery_order_id: string | null;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  accuracy_m: number | null;
  recorded_at: string;
}

export interface TrackPoint {
  lat: number;
  lng: number;
  recorded_at: string;
}

export interface TrackHistory {
  driver_id: string;
  from: string;
  to: string;
  points: TrackPoint[];
  distance_km: number;
  summarized_days: {
    day: string;
    point_count: number;
    distance_km: number;
    path: { lat: number; lng: number }[];
  }[];
}

interface TrailRow {
  day: string;
  point_count: number;
  distance_km: string;
  path: { lat: number; lng: number }[];
}

function num(v: string | null): number | null {
  return v === null ? null : Number(v);
}

/*
 * FR-MAP-011 live driver tracking (BR-MAP-05: pings only while the driver is
 * on shift) and FR-MAP-015 consent. Pings arrive over HTTP (single + batch for
 * deferred ones), are broadcast to dispatchers over SSE, and old detail is
 * summarised by MapJobsService (BR-MAP-08).
 */
@Injectable()
export class TrackingService {
  private readonly events = new Subject<EventPayload>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MapSettingsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- ingest ---------- */

  async recordPing(
    input: PingInput,
    userId: string,
    scope: DataScope,
  ): Promise<PingResult> {
    if (!isValidPoint(input.lat, input.lng)) {
      throw new UnprocessableEntityException({
        code: 'MAP_INVALID_COORDINATES',
        message: 'Latitude/longitude are out of range.',
      });
    }

    const s = await this.settings.get();
    const driver = await this.db()('dlv_drivers')
      .withSchema(APP)
      .where({ id: input.driver_id })
      .select<DriverRow[]>('id', 'name', 'is_active', 'availability_status')
      .first();

    if (!driver || !driver.is_active) {
      throw new NotFoundException({
        code: 'DLV_DRIVER_NOT_FOUND',
        message: 'Driver was not found.',
      });
    }

    const shift = await this.db()('dlv_driver_shifts')
      .withSchema(APP)
      .where({ driver_id: driver.id, status: 'open' })
      .select<ShiftRow[]>('branch_id')
      .first();

    if (!shift && driver.availability_status !== 'on_delivery') {
      throw new UnprocessableEntityException({
        code: 'MAP_DRIVER_NOT_ON_SHIFT',
        message:
          'Location pings are accepted only while the driver is on shift.',
      });
    }

    const branchId = shift?.branch_id ?? null;

    if (branchId) assertBranchInScope(scope, branchId);

    if (s.require_driver_consent) {
      const consent = await this.db()('map_driver_consents')
        .withSchema(APP)
        .where({ driver_id: driver.id })
        .whereNull('revoked_at')
        .select<{ id: string }[]>('id')
        .first();

      if (!consent) {
        throw new UnprocessableEntityException({
          code: 'MAP_CONSENT_REQUIRED',
          message: 'The driver has not given location-tracking consent.',
        });
      }
    }

    const now = Date.now();
    const parsed = input.recorded_at ? Date.parse(input.recorded_at) : now;
    const recordedMs = Number.isFinite(parsed) ? Math.min(parsed, now) : now;
    const recordedAt = new Date(recordedMs);

    const inserted = await this.db()('map_driver_locations')
      .withSchema(APP)
      .insert({
        driver_id: driver.id,
        branch_id: branchId,
        delivery_order_id: input.delivery_order_id ?? null,
        client_generated_id: input.client_generated_id,
        lat: input.lat,
        lng: input.lng,
        heading: input.heading ?? null,
        speed_kmh: input.speed_kmh ?? null,
        accuracy_m: input.accuracy_m ?? null,
        recorded_at: recordedAt,
        created_by: userId,
      })
      .onConflict('client_generated_id')
      .ignore()
      .returning<{ id: string }[]>('id');

    if (inserted.length === 0) {
      const existing = await this.db()('map_driver_locations')
        .withSchema(APP)
        .where({ client_generated_id: input.client_generated_id })
        .select<{ id: string; recorded_at: Date }[]>('id', 'recorded_at')
        .first();

      return {
        id: existing?.id ?? '',
        duplicate: true,
        recorded_at: (existing?.recorded_at ?? recordedAt).toISOString(),
      };
    }

    /* only fresh pings are broadcast (a deferred batch is history) */
    if (now - recordedMs < 5 * 60 * 1000) {
      this.events.next({
        driver_id: driver.id,
        driver_name: driver.name,
        branch_id: branchId,
        delivery_order_id: input.delivery_order_id ?? null,
        lat: input.lat,
        lng: input.lng,
        heading: input.heading ?? null,
        speed_kmh: input.speed_kmh ?? null,
        accuracy_m: input.accuracy_m ?? null,
        recorded_at: recordedAt.toISOString(),
      });
    }

    return {
      id: inserted[0].id,
      duplicate: false,
      recorded_at: recordedAt.toISOString(),
    };
  }

  async recordBatch(
    pings: PingInput[],
    userId: string,
    scope: DataScope,
  ): Promise<BatchResult> {
    const result: BatchResult = { accepted: 0, duplicates: 0, rejected: [] };

    for (let index = 0; index < pings.length; index += 1) {
      try {
        const r = await this.recordPing(pings[index], userId, scope);

        if (r.duplicate) result.duplicates += 1;
        else result.accepted += 1;
      } catch (error) {
        const body = (
          error as { getResponse?: () => unknown } | null
        )?.getResponse?.();
        const code =
          body && typeof body === 'object'
            ? (body as { code?: string }).code
            : undefined;

        result.rejected.push({ index, code: code ?? 'MAP_PING_REJECTED' });
      }
    }

    return result;
  }

  /* ---------- read ---------- */

  async latest(
    scope: DataScope,
    filters: { branch_id?: string; driver_id?: string },
  ): Promise<LiveLocation[]> {
    if (filters.branch_id) assertBranchInScope(scope, filters.branch_id);

    const s = await this.settings.get();
    const query = this.db()
      .from(`${APP}.map_driver_locations as l`)
      .leftJoin(`${APP}.dlv_drivers as d`, 'd.id', 'l.driver_id')
      .distinctOn('l.driver_id')
      .where('l.recorded_at', '>', new Date(Date.now() - 2 * 60 * 60 * 1000))
      .orderBy([
        { column: 'l.driver_id' },
        { column: 'l.recorded_at', order: 'desc' },
      ])
      .select(
        'l.driver_id',
        'd.name as driver_name',
        'l.branch_id',
        'l.delivery_order_id',
        'l.lat',
        'l.lng',
        'l.heading',
        'l.speed_kmh',
        'l.accuracy_m',
        'l.recorded_at',
      );

    if (filters.branch_id) void query.where('l.branch_id', filters.branch_id);
    else applyBranchScope(query, 'l.branch_id', scope);

    if (filters.driver_id) void query.where('l.driver_id', filters.driver_id);

    const rows: unknown = await query;
    const now = Date.now();

    return (rows as LiveRow[]).map((r) => {
      const age = Math.max(
        0,
        Math.round((now - r.recorded_at.getTime()) / 1000),
      );

      return {
        driver_id: r.driver_id,
        driver_name: r.driver_name,
        branch_id: r.branch_id,
        delivery_order_id: r.delivery_order_id,
        lat: Number(r.lat),
        lng: Number(r.lng),
        heading: num(r.heading),
        speed_kmh: num(r.speed_kmh),
        accuracy_m: num(r.accuracy_m),
        recorded_at: r.recorded_at.toISOString(),
        age_seconds: age,
        stale: age > s.stale_after_seconds,
      };
    });
  }

  /* the last known position of one driver (used by the public link) */
  async lastOf(
    driverId: string,
    withinSeconds: number,
  ): Promise<DriverLocationRow | undefined> {
    return this.db()('map_driver_locations')
      .withSchema(APP)
      .where({ driver_id: driverId })
      .where('recorded_at', '>', new Date(Date.now() - withinSeconds * 1000))
      .orderBy('recorded_at', 'desc')
      .select<DriverLocationRow[]>('*')
      .first();
  }

  async history(
    driverId: string,
    fromIso: string,
    toIso: string,
    scope: DataScope,
  ): Promise<TrackHistory> {
    const fromDate = new Date(fromIso);
    const toDate = new Date(toIso);

    if (
      !(fromDate < toDate) ||
      toDate.getTime() - fromDate.getTime() > 7 * 86_400_000
    ) {
      throw new UnprocessableEntityException({
        code: 'MAP_INVALID_RANGE',
        message: 'from must be before to, and the range is at most 7 days.',
      });
    }

    const query = this.db()('map_driver_locations')
      .withSchema(APP)
      .where({ driver_id: driverId })
      .whereBetween('recorded_at', [fromDate, toDate])
      .orderBy('recorded_at', 'asc')
      .limit(20000)
      .select<{ lat: string; lng: string; recorded_at: Date }[]>(
        'lat',
        'lng',
        'recorded_at',
      );

    applyBranchScope(query, 'branch_id', scope);

    const rows = await query;
    const points: TrackPoint[] = rows.map((r) => ({
      lat: Number(r.lat),
      lng: Number(r.lng),
      recorded_at: r.recorded_at.toISOString(),
    }));
    let meters = 0;

    for (let i = 1; i < points.length; i += 1) {
      meters += haversineM(points[i - 1], points[i]);
    }

    const trails = await this.db()('map_driver_trails')
      .withSchema(APP)
      .where({ driver_id: driverId })
      .whereBetween('day', [
        fromDate.toISOString().slice(0, 10),
        toDate.toISOString().slice(0, 10),
      ])
      .orderBy('day', 'asc')
      .select<TrailRow[]>(
        this.db().raw(`to_char(day, 'YYYY-MM-DD') as day`),
        'point_count',
        'distance_km',
        'path',
      );

    return {
      driver_id: driverId,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      points: thin(points, 2000),
      distance_km: roundTo(meters / 1000, 2),
      summarized_days: trails.map((t) => ({
        day: t.day,
        point_count: t.point_count,
        distance_km: Number(t.distance_km),
        path: t.path,
      })),
    };
  }

  /* ---------- SSE ---------- */

  stream(
    scope: DataScope,
    filters: { branch_id?: string; driver_id?: string },
  ): Observable<MessageEvent> {
    if (filters.branch_id) assertBranchInScope(scope, filters.branch_id);

    const snapshot$ = from(this.latest(scope, filters)).pipe(
      mergeMap((rows) => from(rows)),
      map((row): MessageEvent => ({
        type: 'location',
        data: { ...row, snapshot: true },
      })),
    );
    const live$ = this.events.pipe(
      filter(
        (e) =>
          isBranchInScope(scope, e.branch_id) &&
          (!filters.branch_id || e.branch_id === filters.branch_id) &&
          (!filters.driver_id || e.driver_id === filters.driver_id),
      ),
      map((e): MessageEvent => ({
        type: 'location',
        data: { ...e, stale: false, age_seconds: 0 },
      })),
    );
    const beat$ = interval(25_000).pipe(
      map((): MessageEvent => ({
        type: 'ping',
        data: { at: new Date().toISOString() },
      })),
    );

    return concat(snapshot$, merge(live$, beat$));
  }

  /* ---------- consent (FR-MAP-015) ---------- */

  async grantConsent(
    driverId: string,
    notes: string | undefined,
    userId: string,
  ): Promise<{ id: string; driver_id: string; granted_at: Date }> {
    const driver = await this.db()('dlv_drivers')
      .withSchema(APP)
      .where({ id: driverId })
      .select<{ id: string }[]>('id')
      .first();

    if (!driver) {
      throw new NotFoundException({
        code: 'DLV_DRIVER_NOT_FOUND',
        message: 'Driver was not found.',
      });
    }

    const [row] = await this.db()('map_driver_consents')
      .withSchema(APP)
      .insert({
        driver_id: driverId,
        consent_type: 'location_tracking',
        notes: notes ?? null,
        granted_by: userId,
      })
      .returning<{ id: string; driver_id: string; granted_at: Date }[]>([
        'id',
        'driver_id',
        'granted_at',
      ]);

    return row;
  }

  /* withdrawal is a timestamp, the row stays (audit) */
  async revokeConsent(id: string): Promise<{ id: string; revoked_at: Date }> {
    const [row] = await this.db()('map_driver_consents')
      .withSchema(APP)
      .where({ id })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() })
      .returning<{ id: string; revoked_at: Date }[]>(['id', 'revoked_at']);

    if (!row) {
      throw new NotFoundException({
        code: 'MAP_CONSENT_NOT_FOUND',
        message: 'No active consent with this id.',
      });
    }

    return row;
  }

  async listConsents(driverId?: string) {
    const query = this.db()('map_driver_consents')
      .withSchema(APP)
      .orderBy('granted_at', 'desc')
      .limit(200)
      .select<
        {
          id: string;
          driver_id: string;
          consent_type: string;
          granted_at: Date;
          revoked_at: Date | null;
          notes: string | null;
        }[]
      >('id', 'driver_id', 'consent_type', 'granted_at', 'revoked_at', 'notes');

    if (driverId) void query.where({ driver_id: driverId });

    const rows = await query;

    return rows;
  }
}

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { GeocodeService } from '../geocode/geocode.service';
import { haversineM, roundTo, thin } from '../geo.util';
import { APP, errorMessage } from '../map.constants';
import { MapRateLimiter } from '../common/map-rate-limiter.service';
import { MapSettingsService } from '../settings/map-settings.service';

const TICK_MS = 15 * 60 * 1000;
const TRAIL_MAX_POINTS = 60;
const DAYS_PER_RUN = 100;

interface DayRow {
  driver_id: string;
  day: string;
}

interface PointRow {
  lat: string;
  lng: string;
}

export interface RetentionReport {
  days_summarized: number;
  raw_points_deleted: number;
  trails_deleted: number;
  geocode_cache_deleted: number;
  tracking_links_deleted: number;
  pod_otps_deleted: number;
}

/*
 * BR-MAP-08 / FR-MAP-015 — plain timer job (no queue). Every 15 minutes it
 * sweeps the rate limiter; once a day it (1) turns driver pings older than
 * location_retention_days into one simplified trail per driver and day and
 * deletes the exact coordinates, (2) drops trails older than
 * trail_retention_days, (3) purges expired geocode cache, expired tracking
 * links (7 days after expiry) and old OTP rows.
 */
@Injectable()
export class MapJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(MapJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MapSettingsService,
    private readonly geocode: GeocodeService,
    private readonly limiter: MapRateLimiter,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    try {
      this.limiter.sweep();

      const today = new Date().toISOString().slice(0, 10);

      if (this.lastDaily !== today) {
        this.lastDaily = today;
        await this.runRetention();
      }
    } catch (error) {
      this.logger.error(`MAP job failed: ${errorMessage(error)}`);
    }
  }

  async runRetention(): Promise<RetentionReport> {
    const db = this.databaseService.getConnection();
    const s = await this.settings.get();
    const cutoff = new Date(
      Date.now() - s.location_retention_days * 24 * 60 * 60 * 1000,
    );
    const report: RetentionReport = {
      days_summarized: 0,
      raw_points_deleted: 0,
      trails_deleted: 0,
      geocode_cache_deleted: 0,
      tracking_links_deleted: 0,
      pod_otps_deleted: 0,
    };
    const days: { rows: DayRow[] } = await db.raw(
      `SELECT driver_id::text AS driver_id, to_char(recorded_at::date, 'YYYY-MM-DD') AS day
         FROM ${APP}.map_driver_locations
        WHERE recorded_at < ?
        GROUP BY driver_id, recorded_at::date
        ORDER BY recorded_at::date
        LIMIT ${DAYS_PER_RUN}`,
      [cutoff],
    );

    for (const d of days.rows) {
      await db.transaction(async (trx) => {
        const points = await trx('map_driver_locations')
          .withSchema(APP)
          .where({ driver_id: d.driver_id })
          .whereRaw('recorded_at::date = ?::date', [d.day])
          .where('recorded_at', '<', cutoff)
          .orderBy('recorded_at', 'asc')
          .select<PointRow[]>('lat', 'lng');
        const path = points.map((p) => ({
          lat: Number(p.lat),
          lng: Number(p.lng),
        }));
        let meters = 0;

        for (let i = 1; i < path.length; i += 1) {
          meters += haversineM(path[i - 1], path[i]);
        }

        if (path.length > 0) {
          await trx('map_driver_trails')
            .withSchema(APP)
            .insert({
              driver_id: d.driver_id,
              day: d.day,
              point_count: path.length,
              distance_km: roundTo(meters / 1000, 2),
              path: JSON.stringify(
                thin(path, TRAIL_MAX_POINTS).map((p) => ({
                  lat: roundTo(p.lat, 4),
                  lng: roundTo(p.lng, 4),
                })),
              ),
            })
            .onConflict(['driver_id', 'day'])
            .merge({
              point_count: trx.raw(
                `${APP}.map_driver_trails.point_count + EXCLUDED.point_count`,
              ),
              distance_km: trx.raw(
                `${APP}.map_driver_trails.distance_km + EXCLUDED.distance_km`,
              ),
            });
        }

        const deleted = await trx('map_driver_locations')
          .withSchema(APP)
          .where({ driver_id: d.driver_id })
          .whereRaw('recorded_at::date = ?::date', [d.day])
          .where('recorded_at', '<', cutoff)
          .del();

        report.raw_points_deleted += deleted;
      });
      report.days_summarized += 1;
    }

    report.trails_deleted = await db('map_driver_trails')
      .withSchema(APP)
      .where(
        'day',
        '<',
        new Date(Date.now() - s.trail_retention_days * 24 * 60 * 60 * 1000),
      )
      .del();
    report.geocode_cache_deleted = await this.geocode.purgeExpired();
    report.tracking_links_deleted = await db('map_tracking_links')
      .withSchema(APP)
      .where('expires_at', '<', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
      .del();
    report.pod_otps_deleted = await db('map_pod_otps')
      .withSchema(APP)
      .where('expires_at', '<', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .del();

    this.logger.log(`MAP retention: ${JSON.stringify(report)}`);

    return report;
  }
}

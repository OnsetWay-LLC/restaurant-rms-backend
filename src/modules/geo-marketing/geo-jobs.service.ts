import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { GeoPassSyncService } from './geo-pass-sync.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoSettingsService } from './geo-settings.service';
import { APP } from './geo.constants';

const TICK_MS = 60 * 60 * 1000;

/*
 * Plain timers (no queue). Hourly: delete old pings (privacy retention),
 * old phone codes, close paid deliveries stuck in "pending" after a crash,
 * sweep the in-memory limiter. Disabled with MKT_JOBS_DISABLED=1 like the
 * marketing jobs.
 */
@Injectable()
export class GeoJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(GeoJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
    private readonly limiter: GeoRateLimiter,
    private readonly passSync: GeoPassSyncService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  onApplicationBootstrap(): void {
    if (process.env.MKT_JOBS_DISABLED === '1') {
      this.logger.warn('Geo marketing jobs are disabled (MKT_JOBS_DISABLED=1)');

      return;
    }

    this.timer = setInterval(() => void this.run(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  async run(): Promise<{
    pings_deleted: number;
    codes_deleted: number;
    stale_closed: number;
    pass_logs_deleted: number;
    pass_registrations_deleted: number;
    google_retry: string;
  }> {
    try {
      const settings = await this.settings.get();

      /* old offer events keep their counts but lose the link to the ping row */
      await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .where(
          'created_at',
          '<',
          this.db().raw(`now() - (? * interval '1 day')`, [
            settings.ping_retention_days,
          ]),
        )
        .whereNotNull('ping_id')
        .update({ ping_id: null });

      const pings = await this.db()('mkt_geo_pings')
        .withSchema(APP)
        .where(
          'created_at',
          '<',
          this.db().raw(`now() - (? * interval '1 day')`, [
            settings.ping_retention_days,
          ]),
        )
        .delete();
      const codes = await this.db()('mkt_geo_phone_codes')
        .withSchema(APP)
        .where('created_at', '<', this.db().raw(`now() - interval '1 day'`))
        .delete();
      const stale = await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ status: 'pending' })
        .where(
          'created_at',
          '<',
          this.db().raw(`now() - interval '10 minutes'`),
        )
        .update({
          status: 'failed',
          error_code: 'STALE_PENDING',
          updated_at: this.db().fn.now(),
        });

      this.limiter.sweep();

      /* wallet passes: old device logs and dead registrations, then push again what Google refused */
      const passes = await this.passSync.cleanup();
      const retry = await this.passSync.retryFailed();

      return {
        pings_deleted: pings,
        codes_deleted: codes,
        stale_closed: stale,
        pass_logs_deleted: passes.logs_deleted,
        pass_registrations_deleted: passes.registrations_deleted,
        google_retry:
          retry === 'queued'
            ? 'queued'
            : `ok ${retry.ok}, failed ${retry.failed}`,
      };
    } catch (error: unknown) {
      this.logger.error(`Geo cleanup failed: ${String(error)}`);

      return {
        pings_deleted: 0,
        codes_deleted: 0,
        stale_closed: 0,
        pass_logs_deleted: 0,
        pass_registrations_deleted: 0,
        google_retry: 'error',
      };
    }
  }
}

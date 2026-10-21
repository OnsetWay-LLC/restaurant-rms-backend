import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { NotificationsService } from '../../notifications/notifications.service';

import { FiscalService } from '../fiscal/fiscal.service';

import { FxRatesService } from './fx-rates.service';
import { FxRepository } from './fx.repository';

const TICK_MS = 5 * 60 * 1000;
/* after a failure, try again sooner than the interval */
const RETRY_MS = 30 * 60 * 1000;

/*
 * Decision 19 — when auto fetch is on (default): fetches the rates at
 * the start of every restaurant day and then every N hours; warns once
 * a day about currencies with no rate for today.
 */
@Injectable()
export class FxJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(FxJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly service: FxRatesService,
    private readonly repository: FxRepository,
    private readonly notifications: NotificationsService,
    private readonly fiscalService: FiscalService,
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
      const settings = await this.repository.settings();

      if (!settings.fx_auto_fetch) return;

      const last = settings.fx_last_fetch_at?.getTime() ?? 0;
      const wait =
        settings.fx_last_fetch_status === 'failed'
          ? Math.min(RETRY_MS, settings.fx_fetch_interval_hours * 3600000)
          : settings.fx_fetch_interval_hours * 3600000;

      /*
       * 2026-10-21: the first fetch of every restaurant day (so the
       * day's postings use the day's rate), then every N hours.
       */
      const newDay =
        settings.fx_last_fetch_status !== 'failed' &&
        settings.fx_last_fetch_date !== (await this.fiscalService.today());

      if (!newDay && Date.now() - last < wait) return;

      await this.service.fetchRates(null).catch(() => undefined);
      await this.warnMissing();
    } catch (error) {
      this.logger.error(`FX job failed: ${String(error)}`);
    }
  }

  private async warnMissing(): Promise<void> {
    const status = await this.service.status();
    const missing = status.currencies.filter((row) => row.stale_today);

    if (missing.length === 0) return;

    await this.notifications.notifySafe({
      type: 'accounting.fx_rate_missing',
      params: {
        date: status.today,
        currencies: missing.map((row) => row.currency_code),
        blocked: missing
          .filter((row) => row.blocked)
          .map((row) => row.currency_code),
      },
      entity: {
        kind: 'fx_rates',
        id: `missing:${status.today}`,
        label: status.today,
      },
      branchId: null,
      recipients: {
        permissions: [{ code: 'org.fx_rate.manage', branchId: null }],
      },
      dedupeKey: `fx_rate_missing:${status.today}`,
    });
  }
}

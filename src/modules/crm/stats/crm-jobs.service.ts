import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { PrivacyService } from '../dsar/privacy.service';

import { CrmStatsService } from './crm-stats.service';

const TICK_MS = 15 * 60 * 1000;

/*
 * Decision C2 — the daily CRM jobs run from a plain timer (no queue):
 * health statuses and VIP demotions once a day, and the retention rule once
 * a month (it anonymizes only when auto_anonymize is on in the settings).
 */
@Injectable()
export class CrmJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(CrmJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';
  private lastMonthly = '';

  constructor(
    private readonly stats: CrmStatsService,
    private readonly privacy: PrivacyService,
    private readonly databaseService: DatabaseService,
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
      const today = new Date().toISOString().slice(0, 10);

      if (this.lastDaily !== today) {
        this.lastDaily = today;
        await this.stats.refreshHealth();
        await this.stats.evaluateAllVip();
      }

      const month = today.slice(0, 7);

      if (this.lastMonthly !== month) {
        this.lastMonthly = month;

        const settings = await this.databaseService
          .getConnection()('crm_settings')
          .withSchema('app')
          .where({ id: 1 })
          .select<{ auto_anonymize: boolean }[]>('auto_anonymize')
          .first();

        if (settings?.auto_anonymize) {
          await this.privacy.runRetention(null, null);
        }
      }
    } catch (error) {
      this.logger.error(`CRM job failed: ${String(error)}`);
    }
  }
}

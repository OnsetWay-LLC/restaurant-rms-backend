import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { CostCenterTagsService } from '../cost-centers/cost-center-tags.service';
import { DepreciationService } from '../fixed-assets/depreciation.service';
import { FixedAssetsRepository } from '../fixed-assets/fixed-assets.repository';
import { FiscalService } from '../fiscal/fiscal.service';

import { addMonths, monthStart } from './n7.common';

const TICK_MS = 30 * 60 * 1000;
const DEFAULT_TAG_DAYS = 3;

/*
 * N7_ACC jobs (plain setInterval, no queue):
 * - monthly depreciation: from `job_day` of a month, posts the previous
 *   month (and any missed earlier month) once; idempotent per asset+period;
 * - once a day, tags the recent untagged journal lines that have a default
 *   cost centre for their account.
 */
@Injectable()
export class N7JobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(N7JobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastTagDay = '';
  private running = false;

  constructor(
    private readonly repository: FixedAssetsRepository,
    private readonly depreciation: DepreciationService,
    private readonly tags: CostCenterTagsService,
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
    if (this.running) return;

    this.running = true;

    try {
      const today = await this.fiscalService.today();

      await this.depreciate(today);
      await this.tagDefaults(today);
    } catch (error) {
      this.logger.error(`N7 job failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async depreciate(today: string): Promise<void> {
    const settings = await this.repository.getSettings();

    if (!settings.depreciation_job_enabled) return;

    if (Number(today.slice(8, 10)) < settings.job_day) return;

    const previous = addMonths(monthStart(today), -1);

    if (await this.repository.monthAlreadyRun(previous)) return;

    await this.depreciation.run(
      { period_month: previous.slice(0, 7) },
      null,
      'job',
    );
  }

  private async tagDefaults(today: string): Promise<void> {
    if (this.lastTagDay === today) return;

    const tagged = await this.tags.applyDefaultsRecent(DEFAULT_TAG_DAYS, today);

    this.lastTagDay = today;

    if (tagged > 0) {
      this.logger.log(
        `Tagged ${tagged} journal lines with default cost centres.`,
      );
    }
  }
}

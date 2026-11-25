import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { QualityAlertsService } from './alerts/quality-alerts.service';
import { HaccpService } from './haccp/haccp.service';
import { VarianceService } from './variance/variance.service';

const TICK_MS = 60 * 1000;
const SLOW_EVERY = 5;

/*
 * Plain timer (no queue): every minute the unacknowledged alerts that are
 * due go up one level; every 5 minutes overdue HACCP checks are flagged and
 * yesterday's variance is computed for branches whose local day is over.
 */
@Injectable()
export class QualityJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(QualityJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticks = 0;
  private running = false;

  constructor(
    private readonly alerts: QualityAlertsService,
    private readonly haccp: HaccpService,
    private readonly variance: VarianceService,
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
      await this.alerts.escalateDue();

      this.ticks += 1;

      if (this.ticks % SLOW_EVERY === 1) {
        await this.haccp.checkOverdue();
        await this.variance.computeYesterdayForAll();
      }
    } catch (error) {
      this.logger.error(`Quality job failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { AutomationsService } from '../automations/automations.service';
import { ReportsService } from '../reports/reports.service';

import { DispatcherService } from './dispatcher.service';

const SEND_TICK_MS = 30 * 1000;
const AUTOMATION_TICK_MS = 15 * 60 * 1000;
const ATTRIBUTION_TICK_MS = 60 * 60 * 1000;

/*
 * Plain timers, no queue (decision C2). Disabled with MKT_JOBS_DISABLED=1
 * (e.g. for a second app instance or for tests).
 */
@Injectable()
export class MktJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(MktJobsService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly dispatcher: DispatcherService,
    private readonly automations: AutomationsService,
    private readonly reports: ReportsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.MKT_JOBS_DISABLED === '1') {
      this.logger.warn('Marketing jobs are disabled (MKT_JOBS_DISABLED=1)');

      return;
    }

    this.timers = [
      setInterval(() => void this.send(), SEND_TICK_MS),
      setInterval(() => void this.automate(), AUTOMATION_TICK_MS),
      setInterval(() => void this.attribute(), ATTRIBUTION_TICK_MS),
    ];

    for (const t of this.timers) t.unref();
  }

  onApplicationShutdown(): void {
    for (const t of this.timers) clearInterval(t);

    this.timers = [];
  }

  async send(): Promise<void> {
    try {
      await this.dispatcher.runCycle();
    } catch (error) {
      this.logger.error(`Send cycle failed: ${String(error)}`);
    }
  }

  async automate(): Promise<void> {
    try {
      await this.automations.evaluateAllActive();
    } catch (error) {
      this.logger.error(`Automation cycle failed: ${String(error)}`);
    }
  }

  async attribute(): Promise<void> {
    try {
      await this.reports.refreshRecent();
    } catch (error) {
      this.logger.error(`Attribution refresh failed: ${String(error)}`);
    }
  }
}

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DlvOrdersService } from './dlv-orders.service';
import { DlvPlatformOrdersService } from './dlv-platform-orders.service';

/*
 * Plain timer (no queue): late flags, expiry of unanswered platform orders
 * and the backoff retry of failed webhook events. DLV_JOBS_DISABLED=true
 * stops it.
 */
@Injectable()
export class DlvOpsJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DlvOpsJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly orders: DlvOrdersService,
    private readonly platform: DlvPlatformOrdersService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.DLV_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, 30000);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  async tick(): Promise<void> {
    try {
      await this.orders.markLate();
      await this.platform.expireOverdue();
      await this.platform.retryDueEvents();
    } catch (error) {
      this.logger.warn(
        `DLV job failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }
}

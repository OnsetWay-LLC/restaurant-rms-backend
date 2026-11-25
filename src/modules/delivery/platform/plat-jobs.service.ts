import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { PlatMenuSyncService } from './plat-menu-sync.service';
import { PlatOutboundService } from './plat-outbound.service';

/*
 * Plain timer (no queue broker): sends due outbound pushes and runs the menu
 * availability sync of providers that turned it on. DLV_JOBS_DISABLED=true
 * (shared with the D1 jobs) stops it.
 */
@Injectable()
export class PlatJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PlatJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly outbound: PlatOutboundService,
    private readonly menu: PlatMenuSyncService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.DLV_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, 15000);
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
      await this.menu.runDue();
      await this.outbound.processDue();
    } catch (error) {
      this.logger.warn(
        `Platform job failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }
}

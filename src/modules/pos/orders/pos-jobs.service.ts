import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { ChequeReportsService } from './cheque-reports.service';
import { KitchenArchiveService } from './kitchen-archive.service';

const TICK_MS = 15 * 60 * 1000;

/*
 * Daily POS jobs from a plain timer (no queue): the cheque due alerts (E5)
 * and the move of old kitchen tickets to the archive (B19).
 */
@Injectable()
export class PosJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PosJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';

  constructor(
    private readonly cheques: ChequeReportsService,
    private readonly archive: KitchenArchiveService,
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
    const today = new Date().toISOString().slice(0, 10);

    if (this.lastDaily === today) return;

    this.lastDaily = today;

    try {
      await this.cheques.sendDueAlerts();
    } catch (error) {
      this.logger.error(`Cheque alert job failed: ${String(error)}`);
    }

    try {
      await this.archive.archiveOld();
    } catch (error) {
      this.logger.error(`Kitchen archive job failed: ${String(error)}`);
    }
  }
}

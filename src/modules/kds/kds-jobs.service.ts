import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { KdsPrintService } from './kds-print.service';
import { KdsSyncService } from './kds-sync.service';
import { APP } from './kds.types';

const TICK_MS = 3000;

/*
 * Plain timer (no queue, like the CRM jobs): every few seconds it builds
 * tickets from sent POS lines, fires due courses, re-evaluates rush mode and
 * works the print queue (retry with backoff, fallback printer after 3 failures).
 */
@Injectable()
export class KdsJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(KdsJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly sync: KdsSyncService,
    private readonly printing: KdsPrintService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.KDS_JOBS_DISABLED === 'true') return;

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
      const branches = await this.databaseService
        .getConnection()('kds_stations')
        .withSchema(APP)
        .where({ is_active: true })
        .distinct('branch_id')
        .select<{ branch_id: string }[]>('branch_id');

      for (const branch of branches) {
        await this.sync.syncBranch(branch.branch_id);
      }

      await this.printing.processDue();
    } catch (error) {
      this.logger.error(`KDS job failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }
}

import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { CouponsService } from './coupons.service';
import { PromotionLifecycleService } from './promotion-lifecycle.service';

const MINUTE = 60_000;

/* plain timers, like the CRM jobs: no queue is needed for these */
@Injectable()
export class PromotionJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PromotionJobsService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly lifecycle: PromotionLifecycleService,
    private readonly coupons: CouponsService,
  ) {}

  onModuleInit(): void {
    if (process.env.PRM_JOBS_DISABLED === 'true') return;

    this.timers.push(
      setInterval(
        () => void this.safe('lifecycle', () => this.lifecycle.runDue()),
        MINUTE,
      ),
      setInterval(
        () => void this.safe('coupons', () => this.coupons.expireDue()),
        5 * MINUTE,
      ),
    );
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t);

    this.timers = [];
  }

  private async safe(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error: unknown) {
      this.logger.error(
        `${name} job failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

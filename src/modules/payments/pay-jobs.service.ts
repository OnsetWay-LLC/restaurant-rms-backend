import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { PayIntentsService } from './intents/pay-intents.service';
import { APP, errorMessage } from './payments.constants';

const TICK_MS = 10 * 60 * 1000;
const BATCH = 20;
const STALE_PROCESSING_MS = 2 * 60 * 1000;
const ABANDON_MS = 24 * 60 * 60 * 1000;
const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

/*
 * Plain timer (no queue). Every 10 minutes:
 *  1. a payment stuck in "processing" for 2+ minutes is re-read from the
 *     provider (a webhook may have been missed);
 *  2. a payment nobody finished within 24 hours is canceled at the provider.
 */
@Injectable()
export class PayJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PayJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly intents: PayIntentsService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<{ refreshed: number; canceled: number }> {
    if (this.running) return { refreshed: 0, canceled: 0 };

    this.running = true;

    let refreshed = 0;
    let canceled = 0;

    try {
      const db = this.databaseService.getConnection();
      const stuck = await db('pay_intents')
        .withSchema(APP)
        .where({ status: 'processing' })
        .whereNotNull('provider_intent_id')
        .where('updated_at', '<', new Date(Date.now() - STALE_PROCESSING_MS))
        .orWhere((q) => {
          void q
            .where({ status: 'processing' })
            .whereNotNull('provider_intent_id')
            .whereNull('updated_at')
            .where(
              'created_at',
              '<',
              new Date(Date.now() - STALE_PROCESSING_MS),
            );
        })
        .limit(BATCH)
        .select<{ id: string }[]>('id');

      for (const row of stuck) {
        try {
          await this.intents.refresh(row.id, ALL_BRANCHES);
          refreshed += 1;
        } catch (error) {
          this.logger.warn(`refresh ${row.id} failed: ${errorMessage(error)}`);
        }
      }

      const abandoned = await db('pay_intents')
        .withSchema(APP)
        .whereIn('status', [
          'requires_payment_method',
          'requires_confirmation',
          'requires_action',
        ])
        .where('created_at', '<', new Date(Date.now() - ABANDON_MS))
        .limit(BATCH)
        .select<{ id: string }[]>('id');

      for (const row of abandoned) {
        try {
          await this.intents.cancel(row.id, {}, ALL_BRANCHES);
          canceled += 1;
        } catch (error) {
          this.logger.warn(`cancel ${row.id} failed: ${errorMessage(error)}`);
        }
      }
    } finally {
      this.running = false;
    }

    return { refreshed, canceled };
  }
}

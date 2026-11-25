import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import { QrRateLimiter } from './qr-rate-limiter.service';
import { QrRequestsService } from './qr-requests.service';
import { QrSessionService } from './qr-session.service';
import { APP, errorMessage } from './qr.constants';

const TICK_MS = 30_000;
/* the housekeeping runs every 10th tick (5 minutes) */
const CLEANUP_EVERY = 10;
const STALE_DRAFT_HOURS = 3;
const PHONE_KEEP_HOURS = 24;
const CONVERTING_TIMEOUT_MINUTES = 5;

/*
 * F4 - the QR timer (no queue, like the CRM jobs): every 30 s escalate calls
 * nobody answered; every 5 min close sessions whose order is gone, abandon
 * stale open drafts, release drafts stuck in "converting", drop guest phone
 * numbers kept for lookup, and sweep the rate limiter.
 */
@Injectable()
export class QrJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(QrJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticks = 0;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly requests: QrRequestsService,
    private readonly sessions: QrSessionService,
    private readonly limiter: QrRateLimiter,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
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
      await this.requests.escalateDue();

      this.ticks += 1;

      if (this.ticks % CLEANUP_EVERY === 0) await this.cleanup();
    } catch (error) {
      this.logger.error(`QR job failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  async cleanup(): Promise<void> {
    const db = this.databaseService.getConnection();

    await this.sessions.closeStale();

    await db('qr_order_drafts')
      .withSchema(APP)
      .where({ status: 'open' })
      .where(
        'updated_at',
        '<',
        new Date(Date.now() - STALE_DRAFT_HOURS * 3_600_000),
      )
      .update({ status: 'abandoned', updated_at: new Date() });

    await db('qr_order_drafts')
      .withSchema(APP)
      .where({ status: 'converting' })
      .where(
        'updated_at',
        '<',
        new Date(Date.now() - CONVERTING_TIMEOUT_MINUTES * 60_000),
      )
      .update({ status: 'submitted', updated_at: new Date() });

    /* the guest phone is kept only while the draft can still be worked on */
    await db('qr_order_drafts')
      .withSchema(APP)
      .whereNotNull('customer_phone')
      .whereIn('status', ['converted', 'rejected', 'abandoned', 'expired'])
      .where(
        'updated_at',
        '<',
        new Date(Date.now() - PHONE_KEEP_HOURS * 3_600_000),
      )
      .update({ customer_phone: null });

    await db('qr_order_trackers')
      .withSchema(APP)
      .whereNotNull('customer_phone')
      .where('expires_at', '<', new Date())
      .update({ customer_phone: null, phone_purged_at: new Date() });

    await db('qr_push_subscriptions')
      .withSchema(APP)
      .where({ is_active: true })
      .whereIn(
        'tracker_id',
        db('qr_order_trackers')
          .withSchema(APP)
          .where('expires_at', '<', new Date())
          .select('id'),
      )
      .update({ is_active: false });

    this.limiter.sweep();
  }
}

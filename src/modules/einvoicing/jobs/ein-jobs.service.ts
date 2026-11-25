import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { EinvoiceService } from '../einvoice.service';

const TICK_MS = 30 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const BATCH = 20;

/*
 * Plain timer (no queue), like the CRM / FX jobs. Every 30 seconds:
 *   - send the pending documents whose next_attempt_at has come (backoff)
 *   - ask the authority about documents it is still processing
 * Every 10 minutes: the safety-net sweep for sales that were never queued.
 * Set EIN_JOBS_DISABLED=true to stop the timer (tests, a second instance).
 */
@Injectable()
export class EinJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(EinJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastSweep = 0;

  constructor(private readonly einvoice: EinvoiceService) {}

  onApplicationBootstrap(): void {
    if (process.env.EIN_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /* public so the "run now" endpoint can use it */
  async tick(): Promise<{ processed: number; polled: number; swept: number }> {
    if (this.running) return { processed: 0, polled: 0, swept: 0 };

    this.running = true;

    let processed = 0;
    let polled = 0;
    let swept = 0;

    try {
      processed = await this.einvoice.processDue(BATCH);
      polled = await this.einvoice.pollDue(BATCH);

      if (Date.now() - this.lastSweep >= SWEEP_EVERY_MS) {
        this.lastSweep = Date.now();
        swept = await this.einvoice.sweepMissing();
      }
    } catch (error) {
      this.logger.error(`E-invoicing job failed: ${String(error)}`);
    } finally {
      this.running = false;
    }

    return { processed, polled, swept };
  }
}

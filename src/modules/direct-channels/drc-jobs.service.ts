import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DrcAuthService } from './drc-auth.service';
import { DrcPosBridgeService } from './drc-pos-bridge.service';
import { DrcServiceCallsService } from './drc-service-calls.service';
import { errorMessage } from './drc.constants';

const TICK_MS = 5_000;
/* the heavier jobs run every 6th tick (30 s) and the housekeeping every 720th (1 h) */
const POS_EVERY = 6;
const CLEANUP_EVERY = 720;

/*
 * Plain setInterval (no queue): every 5 s ring/escalate the unanswered table
 * calls; every 30 s hand the online orders that are still waiting (failed or
 * scheduled and due) to the POS; hourly delete old OTP codes / sessions.
 */
@Injectable()
export class DrcJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DrcJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticks = 0;

  constructor(
    private readonly service: DrcServiceCallsService,
    private readonly bridge: DrcPosBridgeService,
    private readonly auth: DrcAuthService,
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
    this.ticks += 1;

    try {
      await this.service.ringTick();

      if (this.ticks % POS_EVERY === 0) await this.bridge.pushDue();

      if (this.ticks % CLEANUP_EVERY === 0) {
        await this.auth.cleanup();
        this.auth.sweep();
      }
    } catch (error) {
      this.logger.error(`Direct channels job failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }
}

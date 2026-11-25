import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DrcPaymentPostingService } from './drc-payment-posting.service';
import { DrcPushService } from './drc-push.service';
import { errorMessage } from './drc.constants';

const TICK_MS = 30_000;

/* N8_MISC jobs (plain setInterval): post online / COD payments into the POS, push order status changes */
@Injectable()
export class DrcN8JobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DrcN8JobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly posting: DrcPaymentPostingService,
    private readonly push: DrcPushService,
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
      await this.posting.settleDue();
      await this.push.pushStatusChanges();
    } catch (error) {
      this.logger.error(
        `Direct channels N8 job failed: ${errorMessage(error)}`,
      );
    } finally {
      this.running = false;
    }
  }
}

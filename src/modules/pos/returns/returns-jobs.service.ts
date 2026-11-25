import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { ReturnsAutomationService } from './returns-automation.service';

const TICK_MS = 30 * 1000;

/*
 * RET safety net from a plain timer (no queue): refunds whose stock return was
 * never processed (a crash after the refund committed) and failed stock returns
 * are retried. A tick never overlaps the previous one.
 */
@Injectable()
export class ReturnsJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ReturnsJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly automation: ReturnsAutomationService) {}

  onApplicationBootstrap(): void {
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
      const count = await this.automation.sweep();

      if (count > 0)
        this.logger.log(`Return sweep processed ${count} refund(s).`);
    } catch (error) {
      this.logger.error(`Return sweep failed: ${String(error)}`);
    }

    this.running = false;
  }
}

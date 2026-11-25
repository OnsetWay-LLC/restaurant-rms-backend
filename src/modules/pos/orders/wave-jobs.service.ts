import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { KitchenAckService } from './kitchen-ack.service';
import { LineOpsService } from './line-ops.service';

const TICK_MS = 15 * 1000;

/*
 * W2_POS jobs from a plain timer (no queue): timed fire of held lines
 * (FR-POS-057) and escalation of unacknowledged kitchen changes (FR-POS-060).
 * Both run every 15 seconds; a tick never overlaps the previous one.
 */
@Injectable()
export class WaveJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(WaveJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly lineOps: LineOpsService,
    private readonly acks: KitchenAckService,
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
    if (this.running) return;

    this.running = true;

    try {
      await this.lineOps.fireDue();
    } catch (error) {
      this.logger.error(`Timed fire job failed: ${String(error)}`);
    }

    try {
      await this.acks.escalateOverdue();
    } catch (error) {
      this.logger.error(`Kitchen ack escalation job failed: ${String(error)}`);
    }

    this.running = false;
  }
}

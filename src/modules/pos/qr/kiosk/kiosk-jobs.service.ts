import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { errorMessage } from '../qr.constants';

import { KioskService } from './kiosk.service';

const TICK_MS = 10_000;

/*
 * The kiosk timer (plain setInterval like the other QR jobs): asks the card
 * terminal about sales nobody polls any more (a kiosk that went offline),
 * cancels card sales and counter orders that timed out, syncs counter orders
 * the cashier paid, and retries the POS hand-over of approved cards.
 */
@Injectable()
export class KioskJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(KioskJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly kiosk: KioskService) {}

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
      await this.kiosk.sweep();
    } catch (error) {
      this.logger.error(`Kiosk job failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }
}

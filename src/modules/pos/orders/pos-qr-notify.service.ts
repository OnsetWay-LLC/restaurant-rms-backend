import { Injectable, Logger } from '@nestjs/common';

import { QrHooksService } from '../qr/qr-hooks.service';

/*
 * Non-throwing wrapper over the QR hooks. Call AFTER the POS transaction has
 * committed. A QR problem is logged and never breaks a sale.
 */
@Injectable()
export class PosQrNotifyService {
  private readonly logger = new Logger(PosQrNotifyService.name);

  constructor(private readonly qr: QrHooksService) {}

  private async safe(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(
        `QR hook ${name} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  occupied(tableId: string | null | undefined): Promise<void> {
    if (!tableId) return Promise.resolve();

    return this.safe('onTableOccupied', () => this.qr.onTableOccupied(tableId));
  }

  freed(tableId: string | null | undefined, reason: string): Promise<void> {
    if (!tableId) return Promise.resolve();

    return this.safe('onTableFreed', () =>
      this.qr.onTableFreed(tableId, reason),
    );
  }

  confirmed(orderId: string): Promise<void> {
    return this.safe('onOrderConfirmed', () =>
      this.qr.onOrderConfirmed(orderId),
    );
  }

  ready(orderId: string): Promise<void> {
    return this.safe('onOrderReady', () => this.qr.onOrderReady(orderId));
  }
}

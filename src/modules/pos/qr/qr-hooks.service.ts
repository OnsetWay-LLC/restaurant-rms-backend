import { Injectable } from '@nestjs/common';

import { QrSessionService } from './qr-session.service';
import { QrTrackerService } from './qr-tracker.service';

/*
 * The ONLY class the POS code needs to inject. Every method catches its own
 * errors (a QR problem must never break a sale), so call them after the POS
 * transaction has committed. See NOTES.md for the exact call sites.
 */
@Injectable()
export class QrHooksService {
  constructor(
    private readonly sessions: QrSessionService,
    private readonly trackers: QrTrackerService,
  ) {}

  /* a table got its order (order created on it, or an order moved onto it) */
  onTableOccupied(tableId: string): Promise<void> {
    return this.sessions.onTableOccupied(tableId);
  }

  /* the table is free again, or its order was paid / cancelled / moved away */
  onTableFreed(tableId: string, reason = 'table_freed'): Promise<void> {
    return this.sessions.onTableFreed(tableId, reason);
  }

  /* the order was confirmed / sent: non-dine-in orders get their tracker */
  onOrderConfirmed(orderId: string): Promise<void> {
    return this.trackers.onOrderConfirmed(orderId);
  }

  /* the order status became "ready" */
  onOrderReady(orderId: string): Promise<void> {
    return this.trackers.onOrderReady(orderId);
  }
}

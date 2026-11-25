import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { PurchaseEventsService } from './document-events.service';

const APP = 'app';

interface OrderProgressRow {
  status: string;
  sent_at: Date | null;
  lines: string;
  received_any: boolean;
  all_received: boolean;
  all_invoiced: boolean;
}

/*
 * PUR — the order status that follows its receipts and invoices:
 *   nothing received            → approved / sent (back there after a reversal)
 *   some received               → partially_received
 *   everything ordered received → received
 *   everything received invoiced→ invoiced
 * Draft / pending / cancelled / closed orders are not touched.
 */
@Injectable()
export class PurchaseOrderStatusService {
  constructor(private readonly events: PurchaseEventsService) {}

  async recompute(
    trx: Knex.Transaction,
    orderId: string,
    actorUserId: string | null,
  ): Promise<string> {
    /* FOR UPDATE is not allowed together with GROUP BY: lock first */
    await trx.raw(
      `SELECT id FROM ${APP}.pur_purchase_orders WHERE id = ? FOR UPDATE`,
      [orderId],
    );

    const result = await trx.raw<{ rows: OrderProgressRow[] }>(
      `
      SELECT o.status, o.sent_at,
             COUNT(l.id)::text AS lines,
             COALESCE(BOOL_OR(l.qty_received > 0), false) AS received_any,
             COALESCE(BOOL_AND(l.qty_received >= l.qty_ordered), false) AS all_received,
             COALESCE(BOOL_AND(l.qty_received > 0 AND l.qty_invoiced >= l.qty_received), false) AS all_invoiced
        FROM ${APP}.pur_purchase_orders o
        LEFT JOIN ${APP}.pur_purchase_order_lines l ON l.order_id = o.id
       WHERE o.id = ?
       GROUP BY o.id
      `,
      [orderId],
    );
    const row = result.rows[0];

    if (!row) return 'unknown';

    const live = [
      'approved',
      'sent',
      'partially_received',
      'received',
      'invoiced',
    ];

    if (!live.includes(row.status)) return row.status;

    let next: string;

    if (!row.received_any) next = row.sent_at ? 'sent' : 'approved';
    else if (!row.all_received) next = 'partially_received';
    else if (row.all_invoiced) next = 'invoiced';
    else next = 'received';

    if (next !== row.status) {
      await trx('pur_purchase_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .update({ status: next, updated_at: new Date() });

      await this.events.log(trx, {
        type: 'order',
        id: orderId,
        event: 'status_changed',
        from: row.status,
        to: next,
        actorUserId,
      });
    }

    return next;
  }
}

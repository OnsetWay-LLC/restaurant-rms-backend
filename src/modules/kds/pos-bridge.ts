import { Injectable, Logger, Optional } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { writeTicketSnapshot } from '../pos/orders/kitchen-archive.service';
import { KitchenService } from '../pos/orders/kitchen.service';

import { APP } from './kds.types';

/*
 * KDS -> POS: when the kitchen marks an item ready, the POS line must move
 * to "ready" so the waiter and the order status follow. If the lead exports
 * KitchenService from PosModule and imports PosModule into KdsModule, the
 * official setLineStatus is used (order event trail, QR notification).
 * Otherwise the same state change is applied directly (no order-event row,
 * no QR push) — see NOTES.md.
 */
@Injectable()
export class KdsPosBridge {
  private readonly logger = new Logger(KdsPosBridge.name);

  constructor(
    private readonly databaseService: DatabaseService,
    @Optional() private readonly kitchen?: KitchenService,
  ) {}

  /* returns true when the POS line is (now) ready; never throws */
  async markLineReady(
    lineId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<boolean> {
    try {
      const db = this.databaseService.getConnection();
      const line = await db('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId })
        .select<{ status: string; kitchen_status: string }[]>(
          'status',
          'kitchen_status',
        )
        .first();

      if (!line || line.status !== 'active') return false;
      if (line.kitchen_status !== 'sent')
        return line.kitchen_status !== 'pending';

      if (this.kitchen) {
        await this.kitchen.setLineStatus(lineId, 'ready', user, scope);

        return true;
      }

      await this.directReady(lineId, user.claims.sub);

      return true;
    } catch (error) {
      this.logger.warn(
        `POS line ${lineId} was not marked ready: ${String(error)}`,
      );

      return false;
    }
  }

  private async directReady(lineId: string, userId: string): Promise<void> {
    await this.databaseService.getConnection().transaction(async (trx) => {
      const found = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId })
        .select<{ order_id: string }[]>('order_id')
        .first();

      if (!found) return;

      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: found.order_id })
        .forUpdate()
        .select<{ id: string; status: string }[]>('id', 'status')
        .first();

      if (!order) return;

      const now = new Date();
      const updated = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: lineId, kitchen_status: 'sent', status: 'active' })
        .update({ kitchen_status: 'ready', ready_at: now });

      if (updated === 0) return;

      const active = await trx('pos_order_lines')
        .withSchema(APP)
        .where({ order_id: order.id, status: 'active' })
        .select<{ kitchen_status: string }[]>('kitchen_status');
      const all = (s: string[]) =>
        active.every((l) => s.includes(l.kitchen_status));

      if (['in_kitchen', 'ready', 'served'].includes(order.status)) {
        const status = all(['served'])
          ? 'served'
          : all(['ready', 'served'])
            ? 'ready'
            : 'in_kitchen';

        if (status !== order.status) {
          await trx('pos_orders')
            .withSchema(APP)
            .where({ id: order.id })
            .update({
              status,
              version: trx.raw('version + 1'),
              updated_at: now,
            });
        }
      }

      await writeTicketSnapshot(trx, lineId, 'ready', userId);
    });
  }
}

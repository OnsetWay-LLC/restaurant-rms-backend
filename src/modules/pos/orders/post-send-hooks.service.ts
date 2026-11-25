import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { OrderLineRow, OrderRow } from './orders.types';

const APP = 'app';

export const ACK_CHANGE_TYPES = [
  'void',
  'modifiers',
  'swap',
  'quantity',
  'notes',
] as const;

export type AckChangeType = (typeof ACK_CHANGE_TYPES)[number];

/*
 * Small write helpers that other POS services call INSIDE their transaction
 * after a change to a line the kitchen already has (FR-POS-060 ack) or after
 * food was thrown away (FR-POS-054 waste log).
 */
@Injectable()
export class PostSendHooksService {
  /* the kitchen must see and acknowledge a change to a sent / ready line */
  async recordChange(
    trx: Knex.Transaction,
    order: OrderRow,
    line: OrderLineRow,
    type: AckChangeType,
    summary: string,
    details: Record<string, unknown>,
    userId: string,
  ): Promise<void> {
    if (!['sent', 'ready'].includes(line.kitchen_status)) return;

    await trx('pos_kitchen_change_acks')
      .withSchema(APP)
      .insert({
        branch_id: order.branch_id,
        order_id: order.id,
        line_id: line.id,
        station_id: line.station_id,
        change_type: type,
        summary: summary.slice(0, 300),
        details: JSON.stringify(details),
        created_by: userId,
      });
  }

  /* the cost of what was already issued for the line, pro rata to the quantity */
  async recordWaste(
    trx: Knex.Transaction,
    order: OrderRow,
    line: OrderLineRow,
    quantity: Decimal,
    reasonCode: string,
    reason: string,
    userId: string,
    approvedBy: string | null,
  ): Promise<void> {
    const sum = await trx('pos_line_stock_movements')
      .withSchema(APP)
      .where({ line_id: line.id })
      .whereNull('reversed_at')
      .sum<{ total: string | null }>('total_cost as total')
      .first();
    const lineQty = new Decimal(line.quantity);
    const cost = new Decimal(sum?.total ?? 0)
      .mul(quantity)
      .div(lineQty.gt(0) ? lineQty : 1)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    await trx('pos_waste_log')
      .withSchema(APP)
      .insert({
        branch_id: order.branch_id,
        order_id: order.id,
        line_id: line.id,
        item_id: line.item_id,
        item_name: line.name,
        quantity: quantity.toFixed(4),
        cost: cost.toFixed(4),
        reason_code: reasonCode,
        reason,
        business_date: order.business_date,
        created_by: userId,
        approved_by: approvedBy,
      });
  }
}

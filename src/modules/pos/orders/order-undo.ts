import { UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { OrderEventRow } from './orders.types';

const APP = 'app';

/* B9: only the very last approved operation, by the same user, in 10 s */
export const UNDO_WINDOW_MS = 10_000;
export const UNDOABLE_EVENTS = [
  'line_voided',
  'discount_applied',
  'comp_applied',
] as const;

function notAllowed(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'POS_UNDO_NOT_ALLOWED',
    message,
  });
}

export function eventPayload(event: OrderEventRow): Record<string, unknown> {
  const raw: unknown = event.payload;

  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }

  return {};
}

/*
 * The last event of the order when it can be undone by this user now.
 * Anything else (a later event, another user, too late) is refused.
 */
export async function loadUndoable(
  q: Knex | Knex.Transaction,
  orderId: string,
  userId: string,
): Promise<OrderEventRow> {
  const last = await q('pos_order_events')
    .withSchema(APP)
    .where({ order_id: orderId })
    .orderBy('seq', 'desc')
    .select<OrderEventRow[]>('*')
    .first();

  if (!last) throw notAllowed('There is nothing to undo on this order.');

  if (!(UNDOABLE_EVENTS as readonly string[]).includes(last.event_type)) {
    throw notAllowed(
      'The last operation on this order cannot be undone (only a void, a discount or a comp).',
    );
  }

  if (last.actor_user_id !== userId) {
    throw notAllowed('Only the user who did the operation can undo it.');
  }

  if (Date.now() - new Date(last.created_at).getTime() > UNDO_WINDOW_MS) {
    throw notAllowed('The 10-second undo window has passed.');
  }

  return last;
}

/* inside the order lock: still the same last event? */
export async function assertStillUndoable(
  trx: Knex.Transaction,
  orderId: string,
  userId: string,
  seq: number,
): Promise<OrderEventRow> {
  const last = await loadUndoable(trx, orderId, userId);

  if (last.seq !== seq) {
    throw notAllowed('The order changed; nothing to undo.');
  }

  return last;
}

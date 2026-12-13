import type { Knex } from 'knex';

import { APP, newToken } from './qr.constants';

const TRACKER_TTL_MS = 24 * 60 * 60 * 1000;

/*
 * C7: the "follow your order" token of an order, for the cashier screens and
 * the receipt QR. Read-only unless `createFor` is given; then a missing
 * tracker is made (same row QrTrackerService.ensureForOrder makes, so both
 * paths agree and the unique order_id keeps it idempotent).
 * Returns null when the order has no live tracker.
 */
export async function trackerTokenOf(
  db: Knex | Knex.Transaction,
  orderId: string,
  createFor?: { branchId: string },
): Promise<string | null> {
  const load = async (): Promise<string | null> => {
    const row = await db('qr_order_trackers')
      .withSchema(APP)
      .where({ order_id: orderId })
      .where('expires_at', '>', new Date())
      .select<{ token: string }[]>('token')
      .first();

    return row?.token ?? null;
  };
  const existing = await load();

  if (existing || !createFor) return existing;

  await db('qr_order_trackers')
    .withSchema(APP)
    .insert({
      order_id: orderId,
      branch_id: createFor.branchId,
      token: newToken(16),
      expires_at: new Date(Date.now() + TRACKER_TTL_MS),
    })
    .onConflict('order_id')
    .ignore();

  return load();
}

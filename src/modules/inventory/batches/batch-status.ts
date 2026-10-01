import type { Knex } from 'knex';

/*
 * FR-INV-003 / BR-INV-05 — batch status is derived, never stored
 * (except the manual "blocked" flag).
 */
export type BatchStatus =
  'active' | 'near_expiry' | 'expired' | 'depleted' | 'blocked';

export const BATCH_STATUSES: BatchStatus[] = [
  'active',
  'near_expiry',
  'expired',
  'depleted',
  'blocked',
];

interface TodayRow {
  today: string;
}

interface NearExpiryRow {
  id: number;
  near_expiry_alert_days: number;
}

/*
 * "Today" in the restaurant timezone (restaurant_profile.timezone),
 * as YYYY-MM-DD. Falls back to the DB date if no profile exists.
 */
export async function fetchRestaurantToday(knex: Knex): Promise<string> {
  const result = await knex.raw<{ rows: TodayRow[] }>(`
    SELECT COALESCE(
      (SELECT (now() AT TIME ZONE timezone)::date
         FROM app.restaurant_profile
        LIMIT 1),
      CURRENT_DATE
    )::text AS today
  `);

  const today = result.rows[0]?.today;

  if (!today) {
    throw new Error('Could not resolve the restaurant date.');
  }

  return today;
}

export async function fetchNearExpiryDays(knex: Knex): Promise<number> {
  const row = await knex<NearExpiryRow>('inv_settings')
    .withSchema('app')
    .select('near_expiry_alert_days')
    .where({ id: 1 })
    .first();

  return row?.near_expiry_alert_days ?? 30;
}

/*
 * Whole days from `from` to `to` (both YYYY-MM-DD).
 */
export function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);

  return Math.round((end - start) / 86_400_000);
}

export function computeBatchStatus(input: {
  is_blocked: boolean;
  qty_on_hand: string | number;
  expiry_date: string;
  today: string;
  near_expiry_days: number;
}): BatchStatus {
  if (input.is_blocked) {
    return 'blocked';
  }

  if (Number(input.qty_on_hand) <= 0) {
    return 'depleted';
  }

  const daysLeft = daysBetween(input.today, input.expiry_date);

  if (daysLeft < 0) {
    return 'expired';
  }

  if (daysLeft <= input.near_expiry_days) {
    return 'near_expiry';
  }

  return 'active';
}

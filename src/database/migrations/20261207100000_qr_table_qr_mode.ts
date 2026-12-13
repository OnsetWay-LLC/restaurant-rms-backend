import type { Knex } from 'knex';

const APP = 'app';

/*
 * C2 (frontend contract): what the table QR allows, per branch.
 * - table_qr_mode: 'order' (default, today's behaviour) or 'menu_and_call'
 *   (the guest sees the menu and calls the waiter, never orders).
 * - order_start: with 'order', 'after_waiter_opens' (default, today's
 *   behaviour) or 'anytime' (the guest may order on an empty table; the
 *   waiter's convert opens it).
 * The defaults keep every existing branch exactly as it behaves today.
 *
 * C1 / C4: "vibrate exactly once" needs to remember the alert was given:
 * qr_order_drafts.ready_alerted_at and qr_order_trackers.vibrated_at. A
 * recall (the order is no longer ready) clears them so the next ready rings.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.qr_settings
      ADD COLUMN table_qr_mode varchar(20) NOT NULL DEFAULT 'order',
      ADD COLUMN order_start varchar(20) NOT NULL DEFAULT 'after_waiter_opens',
      ADD CONSTRAINT ck_qr_settings_table_qr_mode
        CHECK (table_qr_mode IN ('menu_and_call','order')),
      ADD CONSTRAINT ck_qr_settings_order_start
        CHECK (order_start IN ('after_waiter_opens','anytime'));

    ALTER TABLE ${APP}.qr_order_drafts
      ADD COLUMN ready_alerted_at timestamptz NULL;
    ALTER TABLE ${APP}.qr_order_trackers
      ADD COLUMN vibrated_at timestamptz NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.qr_settings
      DROP CONSTRAINT IF EXISTS ck_qr_settings_table_qr_mode,
      DROP CONSTRAINT IF EXISTS ck_qr_settings_order_start,
      DROP COLUMN IF EXISTS table_qr_mode,
      DROP COLUMN IF EXISTS order_start;
    ALTER TABLE ${APP}.qr_order_drafts DROP COLUMN IF EXISTS ready_alerted_at;
    ALTER TABLE ${APP}.qr_order_trackers DROP COLUMN IF EXISTS vibrated_at;
  `);
}

import type { Knex } from 'knex';

/* B5: the kiosk welcome text and the start-button label, per menu language. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.qr_settings
      ADD COLUMN IF NOT EXISTS kiosk_welcome_text jsonb NULL,
      ADD COLUMN IF NOT EXISTS kiosk_start_label jsonb NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.qr_settings
      DROP COLUMN IF EXISTS kiosk_start_label,
      DROP COLUMN IF EXISTS kiosk_welcome_text;
  `);
}

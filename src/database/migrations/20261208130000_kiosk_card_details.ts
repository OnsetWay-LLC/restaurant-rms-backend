import type { Knex } from 'knex';

/* D9: card brand + last 4 digits of a kiosk card payment (never the full number). */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.qr_kiosk_orders
      ADD COLUMN IF NOT EXISTS card_brand varchar(12) NULL,
      ADD COLUMN IF NOT EXISTS card_last4 char(4) NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.qr_kiosk_orders
      DROP COLUMN IF EXISTS card_last4,
      DROP COLUMN IF EXISTS card_brand;
  `);
}

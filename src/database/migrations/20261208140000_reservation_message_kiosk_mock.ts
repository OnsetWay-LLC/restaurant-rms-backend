import type { Knex } from 'knex';

/* C12: per-branch reservation message template. C9: kiosk mock card mode (auto / manual). */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.drc_reservation_message (
      branch_id uuid PRIMARY KEY REFERENCES app.branches(id),
      template varchar(1000) NOT NULL DEFAULT '',
      language varchar(5) NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL
    );
    ALTER TABLE app.qr_settings
      ADD COLUMN IF NOT EXISTS kiosk_card_mock_mode varchar(10) NOT NULL DEFAULT 'auto';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.qr_settings DROP COLUMN IF EXISTS kiosk_card_mock_mode;
    DROP TABLE IF EXISTS app.drc_reservation_message;
  `);
}

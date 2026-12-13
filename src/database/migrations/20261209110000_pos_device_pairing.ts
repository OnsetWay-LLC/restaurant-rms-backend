import type { Knex } from 'knex';

const APP = 'app';

/*
 * C15/C20/C21:
 * - pos_terminals keeps the device token of a KIOSK encrypted (so the owner can
 *   copy the same link again); the check at the door is still the hash.
 * - pos_pairing_codes: one live 6-digit code per terminal (only its hash is kept).
 * - pos_pairing_attempts: wrong codes per IP (rate limit).
 * - restaurant_profile.default_locale: the language a newly paired device opens in.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_terminals
      ADD COLUMN IF NOT EXISTS kiosk_token_enc text NULL,
      ADD COLUMN IF NOT EXISTS kiosk_token_stored_at timestamptz NULL;

    ALTER TABLE ${APP}.restaurant_profile
      ADD COLUMN IF NOT EXISTS default_locale varchar(8) NOT NULL DEFAULT 'ar';

    CREATE TABLE IF NOT EXISTS ${APP}.pos_pairing_codes (
      terminal_id uuid PRIMARY KEY REFERENCES ${APP}.pos_terminals(id) ON DELETE CASCADE,
      code_hash varchar(64) NOT NULL,
      locale varchar(8) NOT NULL DEFAULT 'ar',
      expires_at timestamptz NOT NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_pos_pairing_code_hash
      ON ${APP}.pos_pairing_codes (code_hash);

    CREATE TABLE IF NOT EXISTS ${APP}.pos_pairing_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      ip varchar(45) NOT NULL,
      attempted_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_pos_pairing_attempts
      ON ${APP}.pos_pairing_attempts (ip, attempted_at);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_pairing_attempts;
    DROP TABLE IF EXISTS ${APP}.pos_pairing_codes;
    ALTER TABLE ${APP}.restaurant_profile DROP COLUMN IF EXISTS default_locale;
    ALTER TABLE ${APP}.pos_terminals
      DROP COLUMN IF EXISTS kiosk_token_enc,
      DROP COLUMN IF EXISTS kiosk_token_stored_at;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * G1_WALLET_GEO (wave 5) - finishes the geo-marketing wallet side.
 *
 * - mkt_geo_wallet_assets        the pass artwork the owner uploads (logo / icon / strip PNG);
 *                                the file itself lives in the public uploads folder
 * - mkt_geo_passes (extended)    status (active / voided), locale, pass type id, Google object id,
 *                                version + updated_at (Apple "passesUpdatedSince" tag), Google sync state
 * - mkt_geo_pass_registrations   Apple PassKit web service: which device holds which pass
 * - mkt_geo_pass_logs            the log lines iOS posts to the web service
 * - mkt_geo_test_sends           result log of the SMS / WhatsApp test-send buttons (number masked)
 *
 * No identity columns are created (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.mkt_geo_wallet_assets (
      kind varchar(10) PRIMARY KEY,
      file_path varchar(300) NOT NULL,
      mime varchar(40) NOT NULL DEFAULT 'image/png',
      width integer NOT NULL,
      height integer NOT NULL,
      bytes integer NOT NULL,
      sha256 varchar(64) NOT NULL,
      uploaded_at timestamptz NOT NULL DEFAULT now(),
      uploaded_by uuid,
      CONSTRAINT ck_mkt_geo_wallet_assets_kind CHECK (kind IN ('logo','icon','strip'))
    );

    ALTER TABLE ${APP}.mkt_geo_passes
      ADD COLUMN status varchar(10) NOT NULL DEFAULT 'active',
      ADD COLUMN void_reason varchar(40),
      ADD COLUMN voided_at timestamptz,
      ADD COLUMN locale varchar(2) NOT NULL DEFAULT 'ar',
      ADD COLUMN pass_type_id varchar(100),
      ADD COLUMN external_id varchar(200),
      ADD COLUMN version integer NOT NULL DEFAULT 1,
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN google_sync_status varchar(10),
      ADD COLUMN google_sync_error varchar(100),
      ADD COLUMN google_synced_at timestamptz,
      ADD CONSTRAINT ck_mkt_geo_passes_status CHECK (status IN ('active','voided')),
      ADD CONSTRAINT ck_mkt_geo_passes_locale CHECK (locale IN ('ar','en'));
    CREATE INDEX ix_mkt_geo_passes_offer ON ${APP}.mkt_geo_passes (offer_id) WHERE offer_id IS NOT NULL;
    CREATE INDEX ix_mkt_geo_passes_status ON ${APP}.mkt_geo_passes (platform, status, updated_at DESC);

    CREATE TABLE ${APP}.mkt_geo_pass_registrations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      pass_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_passes(id) ON DELETE CASCADE,
      device_library_id varchar(100) NOT NULL,
      push_token varchar(255),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_mkt_geo_pass_reg UNIQUE (pass_id, device_library_id)
    );
    CREATE INDEX ix_mkt_geo_pass_reg_device ON ${APP}.mkt_geo_pass_registrations (device_library_id);

    CREATE TABLE ${APP}.mkt_geo_pass_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      message text NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${APP}.mkt_geo_test_sends (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      channel varchar(10) NOT NULL,
      provider_code varchar(40),
      to_masked varchar(40) NOT NULL,
      status varchar(12) NOT NULL,
      error_code varchar(60),
      provider_message_id varchar(120),
      requested_by uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_mkt_geo_test_sends_created ON ${APP}.mkt_geo_test_sends (created_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.mkt_geo_test_sends;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_pass_logs;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_pass_registrations;
    DROP INDEX IF EXISTS ${APP}.ix_mkt_geo_passes_status;
    DROP INDEX IF EXISTS ${APP}.ix_mkt_geo_passes_offer;
    ALTER TABLE ${APP}.mkt_geo_passes
      DROP CONSTRAINT IF EXISTS ck_mkt_geo_passes_locale,
      DROP CONSTRAINT IF EXISTS ck_mkt_geo_passes_status,
      DROP COLUMN IF EXISTS google_synced_at,
      DROP COLUMN IF EXISTS google_sync_error,
      DROP COLUMN IF EXISTS google_sync_status,
      DROP COLUMN IF EXISTS updated_at,
      DROP COLUMN IF EXISTS version,
      DROP COLUMN IF EXISTS external_id,
      DROP COLUMN IF EXISTS pass_type_id,
      DROP COLUMN IF EXISTS locale,
      DROP COLUMN IF EXISTS voided_at,
      DROP COLUMN IF EXISTS void_reason,
      DROP COLUMN IF EXISTS status;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_wallet_assets;
  `);
}

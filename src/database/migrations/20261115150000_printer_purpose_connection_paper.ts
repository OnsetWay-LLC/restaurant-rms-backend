import type { Knex } from 'knex';

const APP = 'app';

/*
 * 2026-11-15 - printer settings saved on the printer (Settings > Printers):
 * purpose, connection type, paper width, copies and "default printer of this
 * purpose in the branch". Old printers get the defaults. One default printer
 * per branch and purpose is a unique partial index.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.kds_printers
      ADD COLUMN purpose varchar(20) NOT NULL DEFAULT 'kitchen_tickets',
      ADD COLUMN connection_type varchar(10) NOT NULL DEFAULT 'network',
      ADD COLUMN paper_width varchar(5) NOT NULL DEFAULT '80mm',
      ADD COLUMN copies smallint NOT NULL DEFAULT 1,
      ADD COLUMN is_default_for_purpose boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT ck_kds_printers_purpose
        CHECK (purpose IN ('kitchen_tickets','customer_receipts','reports','labels')),
      ADD CONSTRAINT ck_kds_printers_connection
        CHECK (connection_type IN ('network','usb','bluetooth')),
      ADD CONSTRAINT ck_kds_printers_paper
        CHECK (paper_width IN ('80mm','58mm','a4','a5')),
      ADD CONSTRAINT ck_kds_printers_copies CHECK (copies BETWEEN 1 AND 5);

    CREATE UNIQUE INDEX ux_kds_printers_default_purpose
      ON ${APP}.kds_printers (branch_id, purpose) WHERE is_default_for_purpose;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.ux_kds_printers_default_purpose;
    ALTER TABLE ${APP}.kds_printers
      DROP CONSTRAINT IF EXISTS ck_kds_printers_purpose,
      DROP CONSTRAINT IF EXISTS ck_kds_printers_connection,
      DROP CONSTRAINT IF EXISTS ck_kds_printers_paper,
      DROP CONSTRAINT IF EXISTS ck_kds_printers_copies,
      DROP COLUMN IF EXISTS purpose,
      DROP COLUMN IF EXISTS connection_type,
      DROP COLUMN IF EXISTS paper_width,
      DROP COLUMN IF EXISTS copies,
      DROP COLUMN IF EXISTS is_default_for_purpose;
  `);
}

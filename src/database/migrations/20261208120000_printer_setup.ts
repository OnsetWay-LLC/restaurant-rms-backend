import type { Knex } from 'knex';

const APP = 'app';

/*
 * D1-D8 (frontend contract 2026-12-07): printer setup.
 * - purpose 'kiosk_receipts'
 * - device_id points at a POS terminal (kind 'pos' = cashier, 'kiosk' = kiosk), not at dev_devices
 * - a saved sheet layout per printer + the devices it is assigned to
 * - per-branch switch: may the KDS / the POS add a printer
 * - print jobs that are not kitchen tickets (kiosk receipts, test receipts)
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.kds_printers DROP CONSTRAINT IF EXISTS ck_kds_printers_purpose;
    ALTER TABLE ${APP}.kds_printers
      ADD CONSTRAINT ck_kds_printers_purpose
        CHECK (purpose IN ('kitchen_tickets','customer_receipts','kiosk_receipts','reports','labels'));

    ALTER TABLE ${APP}.kds_printers DROP CONSTRAINT IF EXISTS kds_printers_device_id_fkey;
    ALTER TABLE ${APP}.kds_printers
      ADD COLUMN IF NOT EXISTS layout jsonb NULL,
      ADD COLUMN IF NOT EXISTS kiosk_scope varchar(10) NOT NULL DEFAULT 'all',
      ADD COLUMN IF NOT EXISTS kiosk_device_ids uuid[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS terminal_ids uuid[] NOT NULL DEFAULT '{}',
      ADD CONSTRAINT ck_kds_printers_kiosk_scope CHECK (kiosk_scope IN ('all','selected'));

    CREATE TABLE IF NOT EXISTS ${APP}.kds_device_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      allow_add_from_kds boolean NOT NULL DEFAULT true,
      allow_add_from_pos boolean NOT NULL DEFAULT true,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    ALTER TABLE ${APP}.kds_print_jobs ALTER COLUMN ticket_id DROP NOT NULL;
    ALTER TABLE ${APP}.kds_print_jobs ALTER COLUMN kind TYPE varchar(20);
    ALTER TABLE ${APP}.kds_print_jobs DROP CONSTRAINT IF EXISTS ck_kds_print_kind;
    ALTER TABLE ${APP}.kds_print_jobs
      ADD CONSTRAINT ck_kds_print_kind CHECK (kind IN ('ticket','reprint','receipt','test_receipt')),
      ADD COLUMN IF NOT EXISTS document varchar(20) NULL,
      ADD COLUMN IF NOT EXISTS kiosk_order_id uuid NULL,
      ADD COLUMN IF NOT EXISTS order_id uuid NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.kds_print_jobs
      DROP COLUMN IF EXISTS order_id,
      DROP COLUMN IF EXISTS kiosk_order_id,
      DROP COLUMN IF EXISTS document;
    DROP TABLE IF EXISTS ${APP}.kds_device_settings;
    ALTER TABLE ${APP}.kds_printers
      DROP CONSTRAINT IF EXISTS ck_kds_printers_kiosk_scope,
      DROP COLUMN IF EXISTS terminal_ids,
      DROP COLUMN IF EXISTS kiosk_device_ids,
      DROP COLUMN IF EXISTS kiosk_scope,
      DROP COLUMN IF EXISTS layout;
  `);
}

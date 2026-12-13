import type { Knex } from 'knex';

const APP = 'app';

/*
 * Kitchen print routing (per branch) + the new fields of a print job:
 * kind order|addition|void|reprint|expo, part n of N, the order source, the
 * 'simulated' status (a mock printer never says "printed"), the printer that
 * was replaced and a test flag.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${APP}.kds_print_routing (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      mode varchar(24) NOT NULL DEFAULT 'whole_ticket',
      auto_print_pos boolean NOT NULL DEFAULT true,
      auto_print_qr boolean NOT NULL DEFAULT true,
      auto_print_online boolean NOT NULL DEFAULT true,
      auto_print_kiosk boolean NOT NULL DEFAULT true,
      whole_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      expo_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      meal_label boolean NOT NULL DEFAULT true,
      additions varchar(12) NOT NULL DEFAULT 'only_new',
      void_ticket boolean NOT NULL DEFAULT true,
      show_source boolean NOT NULL DEFAULT true,
      online_print_on varchar(12) NOT NULL DEFAULT 'on_accept',
      scheduled_print varchar(12) NOT NULL DEFAULT 'before_time',
      scheduled_lead_minutes smallint NOT NULL DEFAULT 25,
      fallback_enabled boolean NOT NULL DEFAULT true,
      fallback_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      fallback_alert_kds boolean NOT NULL DEFAULT true,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_routing_mode CHECK (mode IN ('whole_ticket','by_station','by_station_with_expo','whole_with_highlight')),
      CONSTRAINT ck_kds_routing_additions CHECK (additions IN ('only_new','full_reprint')),
      CONSTRAINT ck_kds_routing_online CHECK (online_print_on IN ('on_accept','on_arrival')),
      CONSTRAINT ck_kds_routing_scheduled CHECK (scheduled_print IN ('before_time','on_arrival')),
      CONSTRAINT ck_kds_routing_lead CHECK (scheduled_lead_minutes BETWEEN 5 AND 120)
    );

    ALTER TABLE ${APP}.kds_print_jobs
      ADD COLUMN IF NOT EXISTS part_no smallint NULL,
      ADD COLUMN IF NOT EXISTS part_count smallint NULL,
      ADD COLUMN IF NOT EXISTS source varchar(12) NULL,
      ADD COLUMN IF NOT EXISTS service_type varchar(12) NULL,
      ADD COLUMN IF NOT EXISTS table_label varchar(40) NULL,
      ADD COLUMN IF NOT EXISTS scheduled_for timestamptz NULL,
      ADD COLUMN IF NOT EXISTS instead_of_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

    ALTER TABLE ${APP}.kds_print_jobs DROP CONSTRAINT IF EXISTS ck_kds_print_kind;
    ALTER TABLE ${APP}.kds_print_jobs
      ADD CONSTRAINT ck_kds_print_kind CHECK (kind IN ('ticket','reprint','receipt','test_receipt','order','addition','void','expo'));

    ALTER TABLE ${APP}.kds_print_jobs DROP CONSTRAINT IF EXISTS ck_kds_print_status;
    ALTER TABLE ${APP}.kds_print_jobs
      ADD CONSTRAINT ck_kds_print_status CHECK (status IN ('queued','printed','failed','rerouted','simulated'));

    CREATE INDEX IF NOT EXISTS ix_kds_print_order ON ${APP}.kds_print_jobs (order_id) WHERE order_id IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.ix_kds_print_order;
    UPDATE ${APP}.kds_print_jobs SET status = 'printed' WHERE status = 'simulated';
    UPDATE ${APP}.kds_print_jobs SET kind = 'ticket' WHERE kind IN ('order','addition','void','expo');
    ALTER TABLE ${APP}.kds_print_jobs DROP CONSTRAINT IF EXISTS ck_kds_print_status;
    ALTER TABLE ${APP}.kds_print_jobs
      ADD CONSTRAINT ck_kds_print_status CHECK (status IN ('queued','printed','failed','rerouted'));
    ALTER TABLE ${APP}.kds_print_jobs DROP CONSTRAINT IF EXISTS ck_kds_print_kind;
    ALTER TABLE ${APP}.kds_print_jobs
      ADD CONSTRAINT ck_kds_print_kind CHECK (kind IN ('ticket','reprint','receipt','test_receipt'));
    ALTER TABLE ${APP}.kds_print_jobs
      DROP COLUMN IF EXISTS is_test,
      DROP COLUMN IF EXISTS instead_of_printer_id,
      DROP COLUMN IF EXISTS scheduled_for,
      DROP COLUMN IF EXISTS table_label,
      DROP COLUMN IF EXISTS service_type,
      DROP COLUMN IF EXISTS source,
      DROP COLUMN IF EXISTS part_count,
      DROP COLUMN IF EXISTS part_no;
    DROP TABLE IF EXISTS ${APP}.kds_print_routing;
  `);
}

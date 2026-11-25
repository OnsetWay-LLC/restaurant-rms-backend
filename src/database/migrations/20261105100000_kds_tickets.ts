import type { Knex } from 'knex';

const APP = 'app';

/*
 * K1_KDS (wave 2) — kitchen display ticket entity (FR-KDS-002..007, 009).
 *
 * Additive: the POS line-level kitchen status (pos_order_lines.kitchen_status)
 * stays as it is; KDS tickets are built from the sent lines by the KDS module.
 *
 * - kds_settings / kds_station_settings: target prep time, 70% / 100% colour
 *   thresholds (BR-KDS-03), rush threshold (BR-KDS-06), recall window
 *   (BR-KDS-11), course auto-fire delay (BR-KDS-10), printers per station.
 * - kds_printers: printer registry behind the provider interface (mock by default).
 * - kds_tickets / kds_ticket_items: the ticket and its items with the KDS state
 *   machine queued/cooking/ready/bumped/void_requested/voided (BR-KDS-12).
 * - kds_order_courses: held / fired / completed state per order course.
 * - kds_bump_events: append-only event log with client_generated_id (BR-KDS-08).
 * - kds_print_jobs: kitchen print jobs, fallback after 3 failures (BR-KDS-07).
 * - kds_item_actions: report 86 / waste from the kitchen screen (FR-KDS-009).
 * No sequences are created (all ids are uuid), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.kds_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      default_target_prep_seconds integer NOT NULL DEFAULT 600,
      warn_pct smallint NOT NULL DEFAULT 70,
      critical_pct smallint NOT NULL DEFAULT 100,
      rush_threshold integer NOT NULL DEFAULT 12,
      rush_exit_pct smallint NOT NULL DEFAULT 70,
      recall_window_seconds integer NOT NULL DEFAULT 60,
      course_auto_hold boolean NOT NULL DEFAULT true,
      auto_fire_delay_seconds integer NOT NULL DEFAULT 0,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_settings_target CHECK (default_target_prep_seconds BETWEEN 30 AND 7200),
      CONSTRAINT ck_kds_settings_pct CHECK (warn_pct BETWEEN 1 AND 99 AND critical_pct BETWEEN 2 AND 300 AND warn_pct < critical_pct),
      CONSTRAINT ck_kds_settings_rush CHECK (rush_threshold BETWEEN 1 AND 500 AND rush_exit_pct BETWEEN 10 AND 99),
      CONSTRAINT ck_kds_settings_recall CHECK (recall_window_seconds BETWEEN 0 AND 3600),
      CONSTRAINT ck_kds_settings_fire CHECK (auto_fire_delay_seconds BETWEEN 0 AND 3600)
    );

    CREATE TABLE ${APP}.kds_printers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      name varchar(100) NOT NULL,
      provider_key varchar(40) NOT NULL DEFAULT 'mock',
      address varchar(200) NULL,
      device_id uuid NULL REFERENCES ${APP}.dev_devices(id) ON DELETE SET NULL,
      is_active boolean NOT NULL DEFAULT true,
      consecutive_failures integer NOT NULL DEFAULT 0,
      last_status varchar(20) NOT NULL DEFAULT 'unknown',
      last_error varchar(300) NULL,
      last_ok_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_kds_printers_status CHECK (last_status IN ('unknown','ok','failing'))
    );
    CREATE UNIQUE INDEX ux_kds_printers_branch_name
      ON ${APP}.kds_printers (branch_id, lower(name));

    CREATE TABLE ${APP}.kds_station_settings (
      station_id uuid PRIMARY KEY REFERENCES ${APP}.kds_stations(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      target_prep_seconds integer NULL,
      warn_pct smallint NULL,
      critical_pct smallint NULL,
      rush_threshold integer NULL,
      rush_manual boolean NOT NULL DEFAULT false,
      rush_active boolean NOT NULL DEFAULT false,
      rush_since timestamptz NULL,
      printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      fallback_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_station_settings_target CHECK (target_prep_seconds IS NULL OR target_prep_seconds BETWEEN 30 AND 7200),
      CONSTRAINT ck_kds_station_settings_pct CHECK (
        (warn_pct IS NULL OR warn_pct BETWEEN 1 AND 99)
        AND (critical_pct IS NULL OR critical_pct BETWEEN 2 AND 300)
      ),
      CONSTRAINT ck_kds_station_settings_rush CHECK (rush_threshold IS NULL OR rush_threshold BETWEEN 1 AND 500),
      CONSTRAINT ck_kds_station_settings_printers CHECK (
        printer_id IS NULL OR fallback_printer_id IS NULL OR printer_id <> fallback_printer_id
      )
    );
    CREATE INDEX ix_kds_station_settings_branch ON ${APP}.kds_station_settings (branch_id);

    CREATE TABLE ${APP}.kds_tickets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      station_id uuid NULL REFERENCES ${APP}.kds_stations(id) ON DELETE SET NULL,
      send_batch integer NULL,
      priority smallint NOT NULL DEFAULT 0,
      target_prep_seconds integer NOT NULL,
      fired_at timestamptz NULL,
      closed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_kds_tickets_priority CHECK (priority BETWEEN 0 AND 2)
    );
    CREATE UNIQUE INDEX ux_kds_tickets_group
      ON ${APP}.kds_tickets (order_id, COALESCE(station_id, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE(send_batch, -1));
    CREATE INDEX ix_kds_tickets_active ON ${APP}.kds_tickets (branch_id, station_id) WHERE closed_at IS NULL;
    CREATE INDEX ix_kds_tickets_order ON ${APP}.kds_tickets (order_id);

    CREATE TABLE ${APP}.kds_ticket_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_id uuid NOT NULL REFERENCES ${APP}.kds_tickets(id) ON DELETE RESTRICT,
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      course smallint NOT NULL DEFAULT 1,
      name varchar(150) NOT NULL,
      quantity numeric(18,4) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'queued',
      status_before_bump varchar(20) NULL,
      fire_status varchar(10) NOT NULL DEFAULT 'fired',
      fired_at timestamptz NULL,
      started_at timestamptz NULL,
      started_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      ready_at timestamptz NULL,
      bumped_at timestamptz NULL,
      bumped_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      recall_count integer NOT NULL DEFAULT 0,
      void_origin varchar(10) NULL,
      void_requested_at timestamptz NULL,
      void_requested_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      void_reason varchar(200) NULL,
      void_confirmed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      voided_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_kds_items_status CHECK (
        status IN ('queued','cooking','ready','bumped','void_requested','voided')
      ),
      CONSTRAINT ck_kds_items_fire CHECK (fire_status IN ('held','fired')),
      CONSTRAINT ck_kds_items_void_origin CHECK (void_origin IS NULL OR void_origin IN ('pos','kitchen'))
    );
    CREATE UNIQUE INDEX ux_kds_items_line ON ${APP}.kds_ticket_items (line_id);
    CREATE INDEX ix_kds_items_ticket ON ${APP}.kds_ticket_items (ticket_id);
    CREATE INDEX ix_kds_items_status ON ${APP}.kds_ticket_items (status) WHERE status IN ('queued','cooking','ready','void_requested');

    CREATE TABLE ${APP}.kds_order_courses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      course smallint NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'held',
      fire_mode varchar(10) NULL,
      fired_at timestamptz NULL,
      fired_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      completed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_courses_status CHECK (status IN ('held','fired','completed','voided')),
      CONSTRAINT ck_kds_courses_mode CHECK (fire_mode IS NULL OR fire_mode IN ('initial','auto','manual','early'))
    );
    CREATE UNIQUE INDEX ux_kds_courses_order ON ${APP}.kds_order_courses (order_id, course);
    CREATE INDEX ix_kds_courses_held ON ${APP}.kds_order_courses (branch_id) WHERE status = 'held';

    CREATE TABLE ${APP}.kds_bump_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      ticket_id uuid NULL REFERENCES ${APP}.kds_tickets(id) ON DELETE RESTRICT,
      item_id uuid NULL REFERENCES ${APP}.kds_ticket_items(id) ON DELETE RESTRICT,
      station_id uuid NULL REFERENCES ${APP}.kds_stations(id) ON DELETE SET NULL,
      event_type varchar(30) NOT NULL,
      from_status varchar(20) NULL,
      to_status varchar(20) NULL,
      actor_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      client_generated_id varchar(64) NULL,
      payload jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ux_kds_events_client
      ON ${APP}.kds_bump_events (branch_id, event_type, client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_kds_events_ticket ON ${APP}.kds_bump_events (ticket_id, created_at);
    CREATE INDEX ix_kds_events_item ON ${APP}.kds_bump_events (item_id, created_at);

    CREATE TABLE ${APP}.kds_print_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      ticket_id uuid NOT NULL REFERENCES ${APP}.kds_tickets(id) ON DELETE RESTRICT,
      station_id uuid NULL REFERENCES ${APP}.kds_stations(id) ON DELETE SET NULL,
      printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      rerouted_from_printer_id uuid NULL REFERENCES ${APP}.kds_printers(id) ON DELETE SET NULL,
      kind varchar(10) NOT NULL DEFAULT 'ticket',
      parent_job_id uuid NULL REFERENCES ${APP}.kds_print_jobs(id) ON DELETE RESTRICT,
      status varchar(10) NOT NULL DEFAULT 'queued',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      last_error varchar(300) NULL,
      error_code varchar(40) NULL,
      payload jsonb NOT NULL,
      requested_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      printed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_kds_print_kind CHECK (kind IN ('ticket','reprint')),
      CONSTRAINT ck_kds_print_status CHECK (status IN ('queued','printed','failed','rerouted'))
    );
    CREATE INDEX ix_kds_print_due ON ${APP}.kds_print_jobs (next_attempt_at) WHERE status IN ('queued','rerouted');
    CREATE INDEX ix_kds_print_ticket ON ${APP}.kds_print_jobs (ticket_id, created_at);
    CREATE INDEX ix_kds_print_branch_status ON ${APP}.kds_print_jobs (branch_id, status, created_at DESC);

    CREATE TABLE ${APP}.kds_item_actions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      ticket_id uuid NOT NULL REFERENCES ${APP}.kds_tickets(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${APP}.kds_ticket_items(id) ON DELETE RESTRICT,
      menu_item_id uuid NULL REFERENCES ${APP}.mnu_items(id) ON DELETE SET NULL,
      action varchar(12) NOT NULL,
      reason_code varchar(30) NOT NULL,
      qty numeric(18,4) NULL,
      note varchar(300) NULL,
      after_prep boolean NOT NULL DEFAULT false,
      downstream_status varchar(20) NOT NULL DEFAULT 'none',
      actor_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_kds_actions_action CHECK (action IN ('report_86','waste')),
      CONSTRAINT ck_kds_actions_downstream CHECK (downstream_status IN ('none','applied','pending_qlt'))
    );
    CREATE INDEX ix_kds_actions_branch ON ${APP}.kds_item_actions (branch_id, created_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.kds_item_actions;
    DROP TABLE IF EXISTS ${APP}.kds_print_jobs;
    DROP TABLE IF EXISTS ${APP}.kds_bump_events;
    DROP TABLE IF EXISTS ${APP}.kds_order_courses;
    DROP TABLE IF EXISTS ${APP}.kds_ticket_items;
    DROP TABLE IF EXISTS ${APP}.kds_tickets;
    DROP TABLE IF EXISTS ${APP}.kds_station_settings;
    DROP TABLE IF EXISTS ${APP}.kds_printers;
    DROP TABLE IF EXISTS ${APP}.kds_settings;
  `);
}

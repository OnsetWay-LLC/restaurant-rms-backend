import type { Knex } from 'knex';

const APP = 'app';

/*
 * X1 (2026-11-11): branch data export jobs. One row per export request; the
 * files themselves live on disk (BRANCH_EXPORTS_DIR) and are listed in `files`.
 * Primary key is a uuid, so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${APP}.sys_branch_exports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      branch_code varchar(30) NOT NULL,
      branch_name varchar(150) NOT NULL,
      formats text[] NOT NULL,
      include_archived boolean NOT NULL DEFAULT true,
      include_reference_rows boolean NOT NULL DEFAULT true,
      date_from varchar(10) NULL,
      date_to varchar(10) NULL,
      note varchar(300) NULL,
      status varchar(20) NOT NULL DEFAULT 'queued',
      progress jsonb NULL,
      requested_by uuid NOT NULL,
      requested_by_name varchar(200) NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz NULL,
      finished_at timestamptz NULL,
      files jsonb NOT NULL DEFAULT '[]'::jsonb,
      table_count integer NULL,
      row_count bigint NULL,
      reference_row_count bigint NULL,
      manifest jsonb NULL,
      warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
      download_count integer NOT NULL DEFAULT 0,
      expires_at timestamptz NULL,
      error_code varchar(60) NULL,
      error_message text NULL,
      CONSTRAINT ck_sys_branch_exports_status CHECK (status IN ('queued', 'running', 'completed', 'failed', 'expired')),
      CONSTRAINT ck_sys_branch_exports_formats CHECK (
        cardinality(formats) BETWEEN 1 AND 3 AND formats <@ ARRAY['xlsx', 'csv', 'dat']::text[]
      ),
      CONSTRAINT ck_sys_branch_exports_date_from CHECK (date_from IS NULL OR date_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      CONSTRAINT ck_sys_branch_exports_date_to CHECK (date_to IS NULL OR date_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      CONSTRAINT ck_sys_branch_exports_dates CHECK (date_from IS NULL OR date_to IS NULL OR date_from <= date_to)
    );
    CREATE INDEX IF NOT EXISTS ix_sys_branch_exports_time ON ${APP}.sys_branch_exports (requested_at DESC);
    CREATE INDEX IF NOT EXISTS ix_sys_branch_exports_branch ON ${APP}.sys_branch_exports (branch_id, requested_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_sys_branch_exports_running
      ON ${APP}.sys_branch_exports ((true)) WHERE status = 'running';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS ${APP}.sys_branch_exports;`);
}

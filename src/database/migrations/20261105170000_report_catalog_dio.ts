import type { Knex } from 'knex';

const APP = 'app';

/*
 * R1_RPT_DIO (wave 2): printable reports, report catalog / runs, data-io.
 *
 * - rpt_print_profiles: letterhead (company row = branch_id NULL, optional
 *   one row per branch that overrides single fields). Empty fields fall
 *   back to rpt_template / restaurant_profile / the published menu logo.
 * - rpt_report_runs: run log + async execution of heavy report builders.
 * - rpt_exports: record of every PDF / print / role-matrix / export file.
 * - dio_entity_settings: owner can switch an entity off.
 * - dio_export_jobs: async export jobs + full-export controls (reason,
 *   second-person approval, watermark, download limit).
 * - dio_import_jobs: history of validated / committed imports.
 * - sys_settings.backup_interval_hours: 6 / 12 / 24 hour schedule.
 *
 * No sequences (uuid keys), so no sequence grants are needed. The new
 * rpt_ / dio_ tables are data, not log: they ARE part of the backup.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.rpt_print_profiles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      org_name varchar(200),
      org_name_ar varchar(200),
      address varchar(300),
      address_ar varchar(300),
      phone varchar(40),
      email varchar(150),
      tax_number varchar(100),
      logo_path text,
      footer_note varchar(300),
      copyright_text varchar(200),
      accent_color varchar(9) NOT NULL DEFAULT '#111111',
      paper_size varchar(10) NOT NULL DEFAULT 'A4',
      show_printed_by boolean NOT NULL DEFAULT true,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_rpt_print_paper CHECK (paper_size IN ('A4', 'A5', 'Letter')),
      CONSTRAINT ck_rpt_print_color CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})\\?$')
    );
    CREATE UNIQUE INDEX ux_rpt_print_profiles_scope
      ON ${APP}.rpt_print_profiles ((COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)));

    INSERT INTO ${APP}.rpt_print_profiles (branch_id, org_name, org_name_ar, address, phone, tax_number, copyright_text)
    SELECT NULL, t.org_name, t.org_name_ar, t.address, t.phone, t.tax_number, 'ONSET WAY 2026'
      FROM ${APP}.rpt_template t
     WHERE t.id = 1;
    INSERT INTO ${APP}.rpt_print_profiles (branch_id, copyright_text)
    SELECT NULL, 'ONSET WAY 2026'
     WHERE NOT EXISTS (SELECT 1 FROM ${APP}.rpt_print_profiles WHERE branch_id IS NULL);

    CREATE TABLE ${APP}.rpt_report_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      report_code varchar(80) NOT NULL,
      params jsonb NOT NULL DEFAULT '{}'::jsonb,
      execution_mode varchar(5) NOT NULL DEFAULT 'sync',
      status varchar(12) NOT NULL DEFAULT 'queued',
      progress_pct smallint NOT NULL DEFAULT 0,
      requested_by uuid,
      requested_by_name varchar(200),
      branch_scope jsonb,
      requested_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz,
      finished_at timestamptz,
      duration_ms integer,
      row_count integer,
      result jsonb,
      error_code varchar(60),
      error_message text,
      expires_at timestamptz,
      CONSTRAINT ck_rpt_runs_mode CHECK (execution_mode IN ('sync', 'async')),
      CONSTRAINT ck_rpt_runs_status CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
      CONSTRAINT ck_rpt_runs_progress CHECK (progress_pct BETWEEN 0 AND 100)
    );
    CREATE INDEX ix_rpt_runs_user ON ${APP}.rpt_report_runs (requested_by, requested_at DESC);
    CREATE INDEX ix_rpt_runs_status ON ${APP}.rpt_report_runs (status, requested_at);
    CREATE INDEX ix_rpt_runs_code ON ${APP}.rpt_report_runs (report_code, requested_at DESC);

    CREATE TABLE ${APP}.rpt_exports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind varchar(20) NOT NULL,
      report_code varchar(80),
      title varchar(200) NOT NULL,
      format varchar(10) NOT NULL,
      engine varchar(40),
      params jsonb NOT NULL DEFAULT '{}'::jsonb,
      file_name varchar(255) NOT NULL,
      content_sha256 char(64) NOT NULL,
      size_bytes integer NOT NULL DEFAULT 0,
      row_count integer NOT NULL DEFAULT 0,
      run_id uuid,
      issued_report_id uuid,
      branch_id uuid,
      created_by uuid,
      created_by_name varchar(200),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rpt_exports_kind CHECK (kind IN ('report_print', 'report_run', 'export_print', 'role_matrix', 'adhoc'))
    );
    CREATE INDEX ix_rpt_exports_time ON ${APP}.rpt_exports (created_at DESC);
    CREATE INDEX ix_rpt_exports_user ON ${APP}.rpt_exports (created_by, created_at DESC);

    CREATE TABLE ${APP}.dio_entity_settings (
      entity_key varchar(60) PRIMARY KEY,
      is_active boolean NOT NULL DEFAULT true,
      updated_at timestamptz,
      updated_by uuid
    );

    CREATE TABLE ${APP}.dio_export_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_keys text[] NOT NULL,
      filters jsonb NOT NULL DEFAULT '{}'::jsonb,
      format varchar(5) NOT NULL DEFAULT 'xlsx',
      lang varchar(2) NOT NULL DEFAULT 'ar',
      status varchar(20) NOT NULL,
      is_full_export boolean NOT NULL DEFAULT false,
      reason text,
      requested_by uuid NOT NULL,
      requested_by_name varchar(200),
      requested_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid,
      approved_by_name varchar(200),
      decided_at timestamptz,
      decision_note varchar(500),
      started_at timestamptz,
      finished_at timestamptz,
      file_name varchar(255),
      file_path text,
      size_bytes bigint,
      content_sha256 char(64),
      row_count integer,
      truncated boolean NOT NULL DEFAULT false,
      watermark text,
      download_count integer NOT NULL DEFAULT 0,
      max_downloads integer NOT NULL DEFAULT 5,
      expires_at timestamptz,
      error_code varchar(60),
      error_message text,
      CONSTRAINT ck_dio_export_status CHECK (status IN (
        'pending_approval', 'approved', 'rejected', 'queued', 'running',
        'completed', 'failed', 'expired', 'cancelled')),
      CONSTRAINT ck_dio_export_format CHECK (format IN ('xlsx', 'csv')),
      CONSTRAINT ck_dio_export_full_reason CHECK (
        is_full_export = false OR length(btrim(coalesce(reason, ''))) >= 10),
      CONSTRAINT ck_dio_export_self_approval CHECK (
        approved_by IS NULL OR approved_by <> requested_by),
      CONSTRAINT ck_dio_export_keys CHECK (cardinality(entity_keys) BETWEEN 1 AND 40)
    );
    CREATE INDEX ix_dio_export_user ON ${APP}.dio_export_jobs (requested_by, requested_at DESC);
    CREATE INDEX ix_dio_export_status ON ${APP}.dio_export_jobs (status, requested_at);

    CREATE TABLE ${APP}.dio_import_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_key varchar(60) NOT NULL,
      mode varchar(10) NOT NULL,
      file_name varchar(255),
      file_sha256 char(64),
      on_duplicate varchar(12) NOT NULL DEFAULT 'insert_only',
      all_or_nothing boolean NOT NULL DEFAULT true,
      status varchar(12) NOT NULL,
      total_rows integer NOT NULL DEFAULT 0,
      valid_rows integer NOT NULL DEFAULT 0,
      invalid_rows integer NOT NULL DEFAULT 0,
      inserted integer NOT NULL DEFAULT 0,
      updated integer NOT NULL DEFAULT 0,
      skipped integer NOT NULL DEFAULT 0,
      failed integer NOT NULL DEFAULT 0,
      report jsonb,
      created_by uuid,
      created_by_name varchar(200),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dio_import_mode CHECK (mode IN ('validate', 'commit')),
      CONSTRAINT ck_dio_import_policy CHECK (on_duplicate IN ('insert_only', 'skip', 'upsert')),
      CONSTRAINT ck_dio_import_status CHECK (status IN ('validated', 'committed', 'rejected', 'failed'))
    );
    CREATE INDEX ix_dio_import_time ON ${APP}.dio_import_jobs (created_at DESC);
    CREATE INDEX ix_dio_import_entity ON ${APP}.dio_import_jobs (entity_key, created_at DESC);

    ALTER TABLE ${APP}.sys_settings
      ADD COLUMN backup_interval_hours smallint NOT NULL DEFAULT 24,
      ADD CONSTRAINT ck_sys_settings_interval CHECK (backup_interval_hours IN (6, 12, 24));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.sys_settings
      DROP CONSTRAINT IF EXISTS ck_sys_settings_interval,
      DROP COLUMN IF EXISTS backup_interval_hours;
    DROP TABLE IF EXISTS ${APP}.dio_import_jobs;
    DROP TABLE IF EXISTS ${APP}.dio_export_jobs;
    DROP TABLE IF EXISTS ${APP}.dio_entity_settings;
    DROP TABLE IF EXISTS ${APP}.rpt_exports;
    DROP TABLE IF EXISTS ${APP}.rpt_report_runs;
    DROP TABLE IF EXISTS ${APP}.rpt_print_profiles;
  `);
}

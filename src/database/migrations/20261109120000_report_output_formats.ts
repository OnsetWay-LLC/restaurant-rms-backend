import type { Knex } from 'knex';

const APP = 'app';

/*
 * N3_EXPORTS (wave 3): output formats of every report + a data-driven
 * report catalog extension.
 *
 * - rpt_custom_reports: report definitions stored as DATA. The owner sends
 *   a screenshot of a report; a definition is added (API or seed) that reads
 *   either an existing system-tools export ('export') or a read-only
 *   database view named rpt_v_* ('view'), with its columns, labels, filters
 *   and totals. It joins the catalog and gets Excel / CSV / PDF / Word /
 *   print for free. No code change is needed unless the data itself does
 *   not exist yet.
 * - rpt_output_settings: key / value switches (which formats are offered).
 *
 * No sequences (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.rpt_custom_reports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(80) NOT NULL,
      group_key varchar(20) NOT NULL DEFAULT 'system',
      module varchar(40) NOT NULL DEFAULT 'custom',
      title varchar(200) NOT NULL,
      title_ar varchar(200) NOT NULL,
      description varchar(500),
      description_ar varchar(500),
      permission varchar(100) NOT NULL,
      scope varchar(10) NOT NULL DEFAULT 'any',
      source_type varchar(10) NOT NULL,
      source_key varchar(100) NOT NULL,
      columns jsonb NOT NULL DEFAULT '[]'::jsonb,
      filters jsonb NOT NULL DEFAULT '[]'::jsonb,
      totals text[] NOT NULL DEFAULT '{}',
      date_column varchar(63),
      branch_column varchar(63),
      order_by varchar(63),
      orientation varchar(10),
      sort_order integer NOT NULL DEFAULT 100,
      is_active boolean NOT NULL DEFAULT true,
      source_note varchar(300),
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid,
      updated_at timestamptz,
      CONSTRAINT uq_rpt_custom_reports_code UNIQUE (code),
      CONSTRAINT ck_rpt_custom_code CHECK (code ~ '^[a-z0-9][a-z0-9._-]{1,79}$'),
      CONSTRAINT ck_rpt_custom_scope CHECK (scope IN ('any', 'tenant')),
      CONSTRAINT ck_rpt_custom_source CHECK (source_type IN ('export', 'view')),
      CONSTRAINT ck_rpt_custom_view_name CHECK (
        source_type <> 'view' OR source_key ~ '^rpt_v_[a-z0-9_]{1,55}$'
      ),
      CONSTRAINT ck_rpt_custom_orientation CHECK (
        orientation IS NULL OR orientation IN ('portrait', 'landscape')
      ),
      CONSTRAINT ck_rpt_custom_columns CHECK (jsonb_typeof(columns) = 'array'),
      CONSTRAINT ck_rpt_custom_filters CHECK (jsonb_typeof(filters) = 'array'),
      CONSTRAINT ck_rpt_custom_idents CHECK (
        (date_column IS NULL OR date_column ~ '^[a-z_][a-z0-9_]{0,62}$')
        AND (branch_column IS NULL OR branch_column ~ '^[a-z_][a-z0-9_]{0,62}$')
        AND (order_by IS NULL OR order_by ~ '^[a-z_][a-z0-9_]{0,62}$')
      )
    );
    CREATE INDEX ix_rpt_custom_active ON ${APP}.rpt_custom_reports (is_active, sort_order, code);

    CREATE TABLE ${APP}.rpt_output_settings (
      key varchar(60) PRIMARY KEY,
      value jsonb NOT NULL,
      updated_at timestamptz,
      updated_by uuid
    );
    INSERT INTO ${APP}.rpt_output_settings (key, value) VALUES
      ('enabled_formats', '["pdf","xlsx","docx","csv","html"]'::jsonb),
      ('pdf_html_fallback', 'false'::jsonb);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.rpt_output_settings;
    DROP TABLE IF EXISTS ${APP}.rpt_custom_reports;
  `);
}

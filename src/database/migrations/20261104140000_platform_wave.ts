import type { Knex } from 'knex';

const APP = 'app';

/*
 * Platform wave W5 (AUD / SEC / RPT / DSH / DIO). Reserved timestamp
 * 20261104140000.
 *
 * - aud_events / aud_settings: unified audit log, append-only (trigger),
 *   retention setting. No foreign keys on purpose, so a restore never
 *   reverts the trail (the tables are also left out of the backup dump).
 * - sys_audit_events gets the same append-only trigger.
 * - sec_field_permissions / sec_sod_rules / sec_sod_actions /
 *   sec_sod_violations: field level security and segregation of duties.
 * - rpt_template / rpt_issued_reports / rpt_serial_counters: certified
 *   reports registry. The serial uses a counter row (no sequence), so no
 *   sequence grant is needed.
 * - sys_backups.encrypted/key_id, sys_settings.backup_encrypt /
 *   restore_requires_approval, sys_restore_requests: encrypted backups
 *   and second-person approval of a restore.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    -- ------------------------------------------------------------- AUD
    CREATE TABLE ${APP}.aud_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      module varchar(10) NOT NULL,
      action varchar(120) NOT NULL,
      entity_type varchar(80) NOT NULL,
      entity_id varchar(100),
      actor_user_id uuid,
      actor_name varchar(200),
      branch_id uuid,
      severity varchar(10) NOT NULL DEFAULT 'info',
      source varchar(10) NOT NULL DEFAULT 'http',
      before_data jsonb,
      after_data jsonb,
      details jsonb,
      ip varchar(64),
      CONSTRAINT ck_aud_events_severity CHECK (severity IN ('info', 'warning', 'critical')),
      CONSTRAINT ck_aud_events_source CHECK (source IN ('http', 'service', 'system'))
    );
    CREATE INDEX ix_aud_events_occurred ON ${APP}.aud_events (occurred_at DESC);
    CREATE INDEX ix_aud_events_actor ON ${APP}.aud_events (actor_user_id, occurred_at DESC);
    CREATE INDEX ix_aud_events_entity ON ${APP}.aud_events (entity_type, entity_id, occurred_at DESC);
    CREATE INDEX ix_aud_events_module_action ON ${APP}.aud_events (module, action, occurred_at DESC);
    CREATE INDEX ix_aud_events_branch ON ${APP}.aud_events (branch_id, occurred_at DESC);

    CREATE TABLE ${APP}.aud_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      retention_days integer NOT NULL DEFAULT 730,
      log_sensitive_reads boolean NOT NULL DEFAULT true,
      extra_redact_keys text[] NOT NULL DEFAULT '{}',
      last_purge_at timestamptz,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_aud_settings_single CHECK (id = 1),
      CONSTRAINT ck_aud_settings_retention CHECK (retention_days BETWEEN 90 AND 3650)
    );
    INSERT INTO ${APP}.aud_settings (id) VALUES (1);

    CREATE FUNCTION ${APP}.aud_append_only() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('app.aud_purge', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'audit events are append-only (% is not allowed on %)', TG_OP, TG_TABLE_NAME
        USING ERRCODE = '42501';
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_aud_events_append_only
      BEFORE UPDATE OR DELETE ON ${APP}.aud_events
      FOR EACH ROW EXECUTE FUNCTION ${APP}.aud_append_only();
    CREATE TRIGGER trg_aud_events_no_truncate
      BEFORE TRUNCATE ON ${APP}.aud_events
      FOR EACH STATEMENT EXECUTE FUNCTION ${APP}.aud_append_only();
    CREATE TRIGGER trg_sys_audit_events_append_only
      BEFORE UPDATE OR DELETE ON ${APP}.sys_audit_events
      FOR EACH ROW EXECUTE FUNCTION ${APP}.aud_append_only();

    -- ------------------------------------------------------------- SEC
    CREATE TABLE ${APP}.sec_field_permissions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      resource varchar(60) NOT NULL,
      field_name varchar(80) NOT NULL,
      role_id uuid NOT NULL REFERENCES ${APP}.sec_roles(id) ON DELETE CASCADE,
      access varchar(12) NOT NULL,
      note varchar(300),
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_sec_field_permissions_access CHECK (access IN ('hidden', 'masked', 'read_only')),
      CONSTRAINT ux_sec_field_permissions UNIQUE (resource, field_name, role_id)
    );
    CREATE INDEX ix_sec_field_permissions_role ON ${APP}.sec_field_permissions (role_id);

    CREATE TABLE ${APP}.sec_sod_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(60) NOT NULL UNIQUE,
      name varchar(150) NOT NULL,
      description varchar(500),
      rule_type varchar(20) NOT NULL,
      -- permission_pair: one user may not hold both permissions
      permission_a varchar(100),
      permission_b varchar(100),
      -- same_document: one user may not do action A and action B on the same document
      -- action = 'METHOD /normalized/route/:id'
      action_a varchar(200),
      action_b varchar(200),
      mode varchar(10) NOT NULL DEFAULT 'block',
      is_active boolean NOT NULL DEFAULT false,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_sec_sod_rules_type CHECK (rule_type IN ('permission_pair', 'same_document')),
      CONSTRAINT ck_sec_sod_rules_mode CHECK (mode IN ('block', 'warn')),
      CONSTRAINT ck_sec_sod_rules_shape CHECK (
        (rule_type = 'permission_pair' AND permission_a IS NOT NULL AND permission_b IS NOT NULL
          AND permission_a <> permission_b)
        OR
        (rule_type = 'same_document' AND action_a IS NOT NULL AND action_b IS NOT NULL
          AND action_a <> action_b)
      )
    );

    CREATE TABLE ${APP}.sec_sod_actions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rule_id uuid NOT NULL REFERENCES ${APP}.sec_sod_rules(id) ON DELETE CASCADE,
      entity_key varchar(100) NOT NULL,
      actor_user_id uuid NOT NULL,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_sec_sod_actions UNIQUE (rule_id, entity_key, actor_user_id)
    );

    CREATE TABLE ${APP}.sec_sod_violations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rule_id uuid REFERENCES ${APP}.sec_sod_rules(id) ON DELETE SET NULL,
      rule_code varchar(60) NOT NULL,
      rule_type varchar(20) NOT NULL,
      outcome varchar(10) NOT NULL,
      actor_user_id uuid,
      target_user_id uuid,
      entity_key varchar(100),
      action varchar(200),
      details jsonb,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_sec_sod_violations_outcome CHECK (outcome IN ('blocked', 'warned'))
    );
    CREATE INDEX ix_sec_sod_violations_time ON ${APP}.sec_sod_violations (occurred_at DESC);

    INSERT INTO ${APP}.sec_sod_rules
      (code, name, description, rule_type, action_a, action_b, mode, is_active)
    VALUES
      ('JE_CREATE_APPROVE', 'Journal entry: creator cannot approve',
       'The user who created a journal entry may not approve the same entry.',
       'same_document', 'POST /accounting/journal-entries',
       'POST /accounting/journal-entries/:id/actions/approve', 'block', false),
      ('PINV_CREATE_APPROVE', 'Purchase invoice: creator cannot approve',
       'The user who created a purchase invoice may not approve the same invoice.',
       'same_document', 'POST /purchasing/invoices',
       'POST /purchasing/invoices/:id/actions/approve', 'block', false),
      ('PINV_APPROVE_POST', 'Purchase invoice: approver cannot post',
       'The user who approved a purchase invoice may not post the same invoice.',
       'same_document', 'POST /purchasing/invoices/:id/actions/approve',
       'POST /purchasing/invoices/:id/actions/post', 'block', false);

    -- ------------------------------------------------------------- RPT
    CREATE TABLE ${APP}.rpt_template (
      id smallint PRIMARY KEY DEFAULT 1,
      org_name varchar(200),
      org_name_ar varchar(200),
      legal_name varchar(200),
      tax_number varchar(100),
      address varchar(300),
      phone varchar(40),
      header_note varchar(300),
      footer_text varchar(500),
      certification_phrase varchar(300) NOT NULL DEFAULT 'Certified by the system',
      certification_phrase_ar varchar(300) NOT NULL DEFAULT 'صادر ومعتمد من النظام',
      verify_base_url varchar(300),
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_rpt_template_single CHECK (id = 1)
    );
    INSERT INTO ${APP}.rpt_template (id, org_name, legal_name, tax_number, phone)
    SELECT 1, rp.name, rp.legal_name, rp.tax_number, rp.phone
      FROM ${APP}.restaurant_profile rp
     ORDER BY rp.created_at NULLS LAST
     LIMIT 1;
    INSERT INTO ${APP}.rpt_template (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

    CREATE TABLE ${APP}.rpt_serial_counters (
      year integer PRIMARY KEY,
      last_seq integer NOT NULL DEFAULT 0
    );

    CREATE TABLE ${APP}.rpt_issued_reports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      serial_no varchar(30) NOT NULL UNIQUE,
      verify_code varchar(24) NOT NULL UNIQUE,
      report_key varchar(80) NOT NULL,
      title varchar(200) NOT NULL,
      title_ar varchar(200),
      format varchar(10) NOT NULL,
      params jsonb NOT NULL DEFAULT '{}'::jsonb,
      branch_id uuid,
      content_sha256 char(64) NOT NULL,
      row_count integer NOT NULL DEFAULT 0,
      issued_by uuid,
      issued_by_name varchar(200),
      issued_at timestamptz NOT NULL DEFAULT now(),
      status varchar(10) NOT NULL DEFAULT 'valid',
      revoked_at timestamptz,
      revoked_by uuid,
      revoked_reason varchar(300),
      CONSTRAINT ck_rpt_issued_status CHECK (status IN ('valid', 'revoked')),
      CONSTRAINT ck_rpt_issued_revoked CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
    );
    CREATE INDEX ix_rpt_issued_time ON ${APP}.rpt_issued_reports (issued_at DESC);
    CREATE INDEX ix_rpt_issued_key ON ${APP}.rpt_issued_reports (report_key, issued_at DESC);

    -- ------------------------------------------------------------- DIO
    ALTER TABLE ${APP}.sys_backups
      ADD COLUMN encrypted boolean NOT NULL DEFAULT false,
      ADD COLUMN key_id varchar(40);
    ALTER TABLE ${APP}.sys_settings
      ADD COLUMN backup_encrypt boolean NOT NULL DEFAULT false,
      ADD COLUMN restore_requires_approval boolean NOT NULL DEFAULT false;

    CREATE TABLE ${APP}.sys_restore_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      backup_id uuid NOT NULL,
      backup_file varchar(255),
      status varchar(12) NOT NULL DEFAULT 'pending',
      reason varchar(500) NOT NULL,
      requested_by uuid NOT NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      decided_by uuid,
      decided_at timestamptz,
      decision_note varchar(500),
      executed_at timestamptz,
      CONSTRAINT ck_sys_restore_requests_status CHECK (
        status IN ('pending', 'approved', 'rejected', 'executed', 'cancelled')
      ),
      CONSTRAINT ck_sys_restore_requests_four_eyes CHECK (decided_by IS NULL OR decided_by <> requested_by)
    );
    CREATE INDEX ix_sys_restore_requests_backup ON ${APP}.sys_restore_requests (backup_id, status);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.sys_restore_requests;
    ALTER TABLE ${APP}.sys_settings
      DROP COLUMN IF EXISTS restore_requires_approval,
      DROP COLUMN IF EXISTS backup_encrypt;
    ALTER TABLE ${APP}.sys_backups
      DROP COLUMN IF EXISTS key_id,
      DROP COLUMN IF EXISTS encrypted;

    DROP TABLE IF EXISTS ${APP}.rpt_issued_reports;
    DROP TABLE IF EXISTS ${APP}.rpt_serial_counters;
    DROP TABLE IF EXISTS ${APP}.rpt_template;

    DROP TABLE IF EXISTS ${APP}.sec_sod_violations;
    DROP TABLE IF EXISTS ${APP}.sec_sod_actions;
    DROP TABLE IF EXISTS ${APP}.sec_sod_rules;
    DROP TABLE IF EXISTS ${APP}.sec_field_permissions;

    DROP TRIGGER IF EXISTS trg_sys_audit_events_append_only ON ${APP}.sys_audit_events;
    DROP TABLE IF EXISTS ${APP}.aud_settings;
    DROP TABLE IF EXISTS ${APP}.aud_events;
    DROP FUNCTION IF EXISTS ${APP}.aud_append_only();
  `);
}

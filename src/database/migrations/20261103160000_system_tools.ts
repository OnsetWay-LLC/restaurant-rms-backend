import type { Knex } from 'knex';

const APP = 'app';

/*
 * System tools: backup metadata, system settings (nightly backup) and the
 * audit trail of exports / imports / backups / restores.
 *
 * No foreign keys on purpose: these tables are left out of the dump
 * (pg_dump --exclude-table) so a restore never reverts the list of
 * backups or the audit trail, and a restore that drops sec_users must
 * not be blocked by a reference from here.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.sys_backups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind varchar(20) NOT NULL,
      status varchar(20) NOT NULL,
      file_name varchar(255) NOT NULL,
      size_bytes bigint,
      sha256 char(64),
      db_schema varchar(63) NOT NULL,
      tool_version varchar(100),
      error_message text,
      note varchar(200),
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      restored_at timestamptz,
      restored_by uuid,
      CONSTRAINT ck_sys_backups_kind CHECK (kind IN ('manual', 'scheduled', 'pre_restore')),
      CONSTRAINT ck_sys_backups_status CHECK (status IN ('running', 'completed', 'failed')),
      CONSTRAINT ck_sys_backups_size CHECK (size_bytes IS NULL OR size_bytes >= 0)
    );
    CREATE UNIQUE INDEX ux_sys_backups_file ON ${APP}.sys_backups (file_name);
    CREATE INDEX ix_sys_backups_created ON ${APP}.sys_backups (created_at DESC);
    CREATE INDEX ix_sys_backups_kind_status ON ${APP}.sys_backups (kind, status, created_at);

    CREATE TABLE ${APP}.sys_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      backup_enabled boolean NOT NULL DEFAULT false,
      backup_hour smallint NOT NULL DEFAULT 3,
      retention_days integer NOT NULL DEFAULT 30,
      last_auto_backup_at timestamptz,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_sys_settings_single CHECK (id = 1),
      CONSTRAINT ck_sys_settings_hour CHECK (backup_hour BETWEEN 0 AND 23),
      CONSTRAINT ck_sys_settings_retention CHECK (retention_days BETWEEN 1 AND 3650)
    );
    INSERT INTO ${APP}.sys_settings (id) VALUES (1);

    CREATE TABLE ${APP}.sys_audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      actor_user_id uuid,
      action varchar(60) NOT NULL,
      entity_type varchar(60) NOT NULL,
      entity_id varchar(100),
      details jsonb,
      ip varchar(64)
    );
    CREATE INDEX ix_sys_audit_occurred ON ${APP}.sys_audit_events (occurred_at DESC);
    CREATE INDEX ix_sys_audit_action ON ${APP}.sys_audit_events (action, occurred_at DESC);
    CREATE INDEX ix_sys_audit_actor ON ${APP}.sys_audit_events (actor_user_id, occurred_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.sys_audit_events;
    DROP TABLE IF EXISTS ${APP}.sys_settings;
    DROP TABLE IF EXISTS ${APP}.sys_backups;
  `);
}

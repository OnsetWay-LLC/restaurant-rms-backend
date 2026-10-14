import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * NTF part N-5 — scheduled notifications and announcements.
 * - ntf_settings: one row, every timing set by the owner (0 = that
 *   reminder is off). Batch expiry uses inv_settings.near_expiry_alert_days.
 * - ntf_job_runs: last run of each scheduled job (daily jobs run once
 *   per restaurant day; the status is shown to the owner).
 * - ntf_announcements: announcements sent by the management.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable('ntf_settings', (t) => {
    t.smallint('id').primary().defaultTo(1);
    t.boolean('scheduler_enabled').notNullable().defaultTo(true);
    t.smallint('daily_run_hour').notNullable().defaultTo(8);
    t.integer('shift_reminder_minutes').notNullable().defaultTo(30);
    t.integer('absent_after_minutes').notNullable().defaultTo(30);
    t.integer('missing_checkout_minutes').notNullable().defaultTo(60);
    t.integer('document_expiry_days').notNullable().defaultTo(30);
    t.integer('contract_ending_days').notNullable().defaultTo(30);
    t.integer('probation_ending_days').notNullable().defaultTo(14);
    t.integer('period_closing_days').notNullable().defaultTo(3);
    t.integer('overdue_approval_hours').notNullable().defaultTo(24);
    t.integer('retention_read_days').notNullable().defaultTo(90);
    t.integer('retention_all_days').notNullable().defaultTo(180);
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.ntf_settings
    ADD CONSTRAINT chk_ntf_settings_single_row CHECK (id = 1),
    ADD CONSTRAINT chk_ntf_settings_hour CHECK (daily_run_hour BETWEEN 0 AND 23),
    ADD CONSTRAINT chk_ntf_settings_minutes CHECK (
      shift_reminder_minutes BETWEEN 0 AND 720
      AND absent_after_minutes BETWEEN 0 AND 720
      AND missing_checkout_minutes BETWEEN 0 AND 1440),
    ADD CONSTRAINT chk_ntf_settings_days CHECK (
      document_expiry_days BETWEEN 0 AND 365
      AND contract_ending_days BETWEEN 0 AND 365
      AND probation_ending_days BETWEEN 0 AND 365
      AND period_closing_days BETWEEN 0 AND 60
      AND overdue_approval_hours BETWEEN 0 AND 720),
    ADD CONSTRAINT chk_ntf_settings_retention CHECK (
      retention_read_days BETWEEN 7 AND 3650
      AND retention_all_days BETWEEN 30 AND 3650
      AND retention_all_days >= retention_read_days)
  `);

  await knex(`${APP_SCHEMA}.ntf_settings`).insert({ id: 1 });

  await knex.schema.withSchema(APP_SCHEMA).createTable('ntf_job_runs', (t) => {
    t.string('job_code', 40).primary();
    t.timestamp('last_run_at', { useTz: true }).nullable();
    t.date('last_run_date').nullable();
    t.string('last_status', 10).nullable();
    t.integer('last_count').nullable();
    t.string('last_error', 500).nullable();
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('ntf_announcements', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('title', 150).notNullable();
      t.text('body').notNullable();
      t.string('audience_type', 10).notNullable();
      t.specificType('branch_ids', 'uuid[]')
        .notNullable()
        .defaultTo(knex.raw(`'{}'::uuid[]`));
      t.specificType('role_ids', 'uuid[]')
        .notNullable()
        .defaultTo(knex.raw(`'{}'::uuid[]`));
      t.uuid('notification_id').nullable();
      t.integer('recipients_count').notNullable().defaultTo(0);
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.timestamp('withdrawn_at', { useTz: true }).nullable();
      t.uuid('withdrawn_by').nullable();
      t.index(['created_at'], 'idx_ntf_announcements_created');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.ntf_announcements
    ADD CONSTRAINT chk_ntf_announcements_audience
      CHECK (audience_type IN ('all', 'branches', 'roles')),
    ADD CONSTRAINT chk_ntf_announcements_body
      CHECK (char_length(body) BETWEEN 1 AND 2000)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('ntf_announcements');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('ntf_job_runs');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('ntf_settings');
}

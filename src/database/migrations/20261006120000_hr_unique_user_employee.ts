import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-HRM-001 — one system user per employee
 * (sec_users.employee_id was indexed but not unique).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_sec_users_employee
    ON ${APP_SCHEMA}.sec_users (employee_id)
    WHERE employee_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_sec_users_employee`);
}

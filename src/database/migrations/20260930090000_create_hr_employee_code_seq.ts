import type { Knex } from 'knex';

/*
 * FR-HRM-001 — employee_code is generated automatically.
 * A sequence guarantees unique numbers under concurrent creation.
 * Format (project decision): EMP-00001.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    'CREATE SEQUENCE IF NOT EXISTS app.hr_employee_code_seq START 1',
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP SEQUENCE IF EXISTS app.hr_employee_code_seq');
}

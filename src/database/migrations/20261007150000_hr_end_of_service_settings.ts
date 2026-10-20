import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-HRM-014 (project decision 2026-10-07): end-of-service gratuity is
 * a calculation only (no settlement document / approval). The formula
 * comes from the payroll settings:
 *   basis: base_salary | base_plus_allowances
 *   days per year of service, minimum service months, partial years.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_settings', (table) => {
      table.string('eos_basis', 30).notNullable().defaultTo('base_salary');
      table.decimal('eos_days_per_year', 6, 2).notNullable().defaultTo(30);
      table.smallint('eos_min_service_months').notNullable().defaultTo(12);
      table.boolean('eos_prorate_partial_year').notNullable().defaultTo(true);
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_payroll_settings
    ADD CONSTRAINT chk_hr_payroll_settings_eos_basis
      CHECK (eos_basis IN ('base_salary', 'base_plus_allowances')),
    ADD CONSTRAINT chk_hr_payroll_settings_eos_values
      CHECK (eos_days_per_year >= 0 AND eos_min_service_months >= 0)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_payroll_settings
    DROP CONSTRAINT IF EXISTS chk_hr_payroll_settings_eos_basis,
    DROP CONSTRAINT IF EXISTS chk_hr_payroll_settings_eos_values
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_settings', (table) => {
      table.dropColumn('eos_prorate_partial_year');
      table.dropColumn('eos_min_service_months');
      table.dropColumn('eos_days_per_year');
      table.dropColumn('eos_basis');
    });
}

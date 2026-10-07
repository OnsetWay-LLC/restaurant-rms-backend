import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Project decisions (2026-10-07):
 * - Recurring incentives count in the social security base
 *   (is_recurring on the incentive).
 * - A penalty / incentive for a month whose payroll is already
 *   approved moves to the next open month; original_period_month keeps
 *   the month it was recorded for.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_disciplinary_actions', (table) => {
      table.boolean('is_recurring').notNullable().defaultTo(false);
      table.date('original_period_month').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_disciplinary_actions
    ADD CONSTRAINT chk_hr_disciplinary_recurring
      CHECK (is_recurring = false OR category = 'bonus')
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_disciplinary_actions
    DROP CONSTRAINT IF EXISTS chk_hr_disciplinary_recurring
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_disciplinary_actions', (table) => {
      table.dropColumn('original_period_month');
      table.dropColumn('is_recurring');
    });
}

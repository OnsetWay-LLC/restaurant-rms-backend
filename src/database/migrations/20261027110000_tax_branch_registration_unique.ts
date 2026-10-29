import type { Knex } from 'knex';

/*
 * Every branch is its own taxpayer: a tax number / commercial
 * registration can belong to one branch only (partial unique, so
 * branches that have not entered theirs yet are not affected).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_branch_config_tax_number
    ON app.tax_branch_config (tax_registration_number)
    WHERE tax_registration_number IS NOT NULL
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_branch_config_commercial_number
    ON app.tax_branch_config (commercial_registration_number)
    WHERE commercial_registration_number IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS app.uq_tax_branch_config_tax_number');
  await knex.raw(
    'DROP INDEX IF EXISTS app.uq_tax_branch_config_commercial_number',
  );
}

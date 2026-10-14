import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * TAX part T-1b — tax group on a menu category (decision 2026-10-13:
 * by-item basis = the item's group, else its category's). The code is
 * checked against app.tax_groups by the service (codes stay text, as in
 * FR-MNU-015).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_categories', (table) => {
      table.string('tax_group_code', 40).nullable();
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_categories', (table) => {
      table.dropColumn('tax_group_code');
    });
}

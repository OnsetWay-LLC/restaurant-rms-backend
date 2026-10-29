import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC — optional protection of the mother ↔ branch current accounts
 * (1108 / 2105). Off by default: turning it on is the owner's
 * decision (PUT /accounting/settings). Adds one column only.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    t.boolean('protect_current_accounts').notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    t.dropColumn('protect_current_accounts');
  });
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_login_attempts';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.boolean('counts_toward_lockout').notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.dropColumn('counts_toward_lockout');
  });
}

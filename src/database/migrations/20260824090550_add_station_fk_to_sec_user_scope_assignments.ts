import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_user_scope_assignments';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table
      .foreign('station_id', 'fk_sec_user_scope_assignments_station')
      .references('id')
      .inTable(`${APP_SCHEMA}.dev_devices`)
      .onDelete('RESTRICT');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.dropForeign('station_id', 'fk_sec_user_scope_assignments_station');
  });
}

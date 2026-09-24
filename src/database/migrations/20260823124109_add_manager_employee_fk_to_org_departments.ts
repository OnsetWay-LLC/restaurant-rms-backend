import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'org_departments';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table
      .foreign('manager_employee_id', 'fk_org_departments_manager_employee')
      .references('id')
      .inTable(`${APP_SCHEMA}.hr_employees`)
      .onDelete('SET NULL');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.dropForeign(
      'manager_employee_id',
      'fk_org_departments_manager_employee',
    );
  });
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'restaurant_profile';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.string('name', 150).notNullable();

    table.string('legal_name', 200).nullable();

    table.string('email', 255).nullable();

    table.string('phone', 30).nullable();

    table.string('commercial_registration_number', 100).nullable();

    table.string('tax_number', 100).nullable();

    table.string('country_code', 2).notNullable();

    table.string('currency_code', 3).notNullable();

    table.string('timezone', 100).notNullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

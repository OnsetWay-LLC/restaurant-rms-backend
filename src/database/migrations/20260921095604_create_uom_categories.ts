import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'uom_categories';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.string('code', 30).notNullable().unique();

    table.string('name', 100).notNullable();

    table
      .string('dimension', 20)
      .notNullable()
      .checkIn(
        ['weight', 'volume', 'count', 'length', 'area', 'time', 'other'],
        'uom_categories_dimension_check',
      );

    table.boolean('is_system_defined').notNullable().defaultTo(false);

    table.boolean('is_active').notNullable().defaultTo(true);

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
  });

  await knex.raw(`
    CREATE UNIQUE INDEX uom_categories_name_unique_ci
    ON app.uom_categories (LOWER(name))
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

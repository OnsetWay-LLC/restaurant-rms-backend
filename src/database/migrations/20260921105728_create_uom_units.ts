import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'uom_units';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('category_id')
      .notNullable()
      .references('id')
      .inTable('app.uom_categories')
      .onDelete('RESTRICT');

    table.string('code', 30).notNullable();

    table.string('name', 100).notNullable();

    table.string('symbol', 20).notNullable();

    table.decimal('factor_to_category_base', 18, 6).notNullable();

    table.integer('decimal_places').notNullable().defaultTo(2);

    table.boolean('allow_fractional').notNullable().defaultTo(true);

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

    table.unique(['category_id', 'code'], {
      indexName: 'uom_units_category_code_unique',
    });

    table.check(
      'factor_to_category_base > 0',
      [],
      'uom_units_factor_positive_check',
    );
  });

  /*
   * Every category may point to one canonical base unit.
   *
   * Nullable initially because units must exist before
   * the category can reference one.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('uom_categories', (table) => {
      table
        .uuid('canonical_base_unit_id')
        .nullable()
        .references('id')
        .inTable('app.uom_units')
        .onDelete('RESTRICT');
    });

  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.index(['category_id', 'is_active'], 'uom_units_category_active_idx');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('uom_categories', (table) => {
      table.dropColumn('canonical_base_unit_id');
    });

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

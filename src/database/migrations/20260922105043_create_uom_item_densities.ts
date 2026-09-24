import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'uom_item_densities';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.uuid('item_id').notNullable();

    table.decimal('density_value', 18, 6).notNullable();

    table
      .uuid('mass_unit_id')
      .notNullable()
      .references('id')
      .inTable('app.uom_units');

    table
      .uuid('volume_unit_id')
      .notNullable()
      .references('id')
      .inTable('app.uom_units');

    table.string('source', 20).notNullable().defaultTo('manual');

    table
      .timestamp('effective_from', {
        useTz: true,
      })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('effective_to', {
        useTz: true,
      })
      .nullable();

    table
      .timestamp('created_at', {
        useTz: true,
      })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', {
        useTz: true,
      })
      .nullable();

    table.uuid('created_by').nullable();

    table.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE app.uom_item_densities
    ADD CONSTRAINT chk_uom_item_density_value
    CHECK (density_value > 0)
  `);

  await knex.raw(`
    ALTER TABLE app.uom_item_densities
    ADD CONSTRAINT chk_uom_item_density_source
    CHECK (
      source IN (
        'manual',
        'lab_measured',
        'supplier_provided'
      )
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX ux_uom_item_density_active
    ON app.uom_item_densities (item_id)
    WHERE effective_to IS NULL
  `);

  await knex.raw(`
    CREATE INDEX ix_uom_item_density_item
    ON app.uom_item_densities (
      item_id,
      effective_to
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

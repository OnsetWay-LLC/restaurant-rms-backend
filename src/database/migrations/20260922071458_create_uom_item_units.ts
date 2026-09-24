import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'uom_item_units';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('item_id')
      .notNullable()
      .references('id')
      .inTable('app.inv_items')
      .onDelete('CASCADE');

    table
      .uuid('unit_id')
      .notNullable()
      .references('id')
      .inTable('app.uom_units')
      .onDelete('RESTRICT');

    /*
     * A unit may have more than one role for the item:
     * base / alternate / purchase / issue / sale
     */
    table
      .specificType('roles', 'text[]')
      .notNullable()
      .defaultTo(knex.raw(`ARRAY['alternate']::text[]`));

    /*
     * Used by composite/multi-level units later.
     */
    table
      .uuid('parent_item_unit_id')
      .nullable()
      .references('id')
      .inTable('app.uom_item_units')
      .onDelete('RESTRICT');

    table.smallint('level_order').notNullable().defaultTo(0);

    table.decimal('factor_to_parent', 18, 6).notNullable().defaultTo(1);

    table.decimal('factor_to_base', 18, 6).notNullable();

    table.smallint('decimal_places_override').nullable();

    table.boolean('show_dual_display').notNullable().defaultTo(false);

    table
      .uuid('dual_display_unit_id')
      .nullable()
      .references('id')
      .inTable('app.uom_units')
      .onDelete('RESTRICT');

    /*
     * Needed for conversion-factor revisions.
     */
    table
      .timestamp('effective_from', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('effective_to', { useTz: true }).nullable();

    table.text('revision_reason').nullable();

    table.boolean('is_active').notNullable().defaultTo(true);

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.uuid('created_by').nullable();
    table.uuid('updated_by').nullable();

    table.check(
      `roles <@ ARRAY['base','alternate','purchase','issue','sale']::text[]`,
      [],
      'uom_item_units_roles_check',
    );

    table.check(
      'level_order BETWEEN 0 AND 5',
      [],
      'uom_item_units_level_order_check',
    );

    table.check(
      'factor_to_parent > 0',
      [],
      'uom_item_units_factor_to_parent_check',
    );

    table.check(
      'factor_to_base > 0',
      [],
      'uom_item_units_factor_to_base_check',
    );

    table.check(
      'decimal_places_override IS NULL OR decimal_places_override BETWEEN 0 AND 6',
      [],
      'uom_item_units_decimal_places_check',
    );
  });

  /*
   * Same item + same unit can only have one current link.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uom_item_units_active_link_unique
    ON app.uom_item_units (item_id, unit_id)
    WHERE effective_to IS NULL
  `);

  /*
   * Each item can have only one current Base Unit.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uom_item_units_single_base_unique
    ON app.uom_item_units (item_id)
    WHERE effective_to IS NULL
      AND 'base' = ANY(roles)
  `);

  await knex.raw(`
    CREATE INDEX uom_item_units_item_idx
    ON app.uom_item_units (item_id, effective_to)
  `);

  await knex.raw(`
    CREATE INDEX uom_item_units_parent_idx
    ON app.uom_item_units (parent_item_unit_id)
  `);

  /*
   * Existing inventory items already have base_uom_id.
   * Create their required UOM base link.
   */
  await knex.raw(`
    INSERT INTO app.uom_item_units (
      item_id,
      unit_id,
      roles,
      parent_item_unit_id,
      level_order,
      factor_to_parent,
      factor_to_base,
      is_active
    )
    SELECT
      id,
      base_uom_id,
      ARRAY['base']::text[],
      NULL,
      0,
      1,
      1,
      true
    FROM app.inv_items
    WHERE base_uom_id IS NOT NULL
    ON CONFLICT DO NOTHING
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

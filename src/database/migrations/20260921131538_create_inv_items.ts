import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'inv_items';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    /*
     * NULL = item available restaurant-wide.
     * Value = item specific to one branch.
     */
    table
      .uuid('branch_id')
      .nullable()
      .references('id')
      .inTable('app.branches')
      .onDelete('RESTRICT');

    table.string('sku', 64).notNullable().unique();

    table.string('name', 200).notNullable();

    /*
     * Every inventory item must have one base UOM.
     */
    table
      .uuid('base_uom_id')
      .notNullable()
      .references('id')
      .inTable('app.uom_units')
      .onDelete('RESTRICT');

    table.boolean('requires_batch_tracking').notNullable().defaultTo(false);

    table
      .string('costing_method', 20)
      .notNullable()
      .defaultTo('weighted_average')
      .checkIn(['fifo', 'weighted_average'], 'inv_items_costing_method_check');

    table.decimal('moving_avg_cost', 18, 4).notNullable().defaultTo(0);

    table.decimal('reorder_level', 18, 4).nullable();

    table.decimal('reorder_qty', 18, 4).nullable();

    table
      .uuid('reorder_uom_id')
      .nullable()
      .references('id')
      .inTable('app.uom_units')
      .onDelete('RESTRICT');

    table
      .string('status', 20)
      .notNullable()
      .defaultTo('active')
      .checkIn(['active', 'archived'], 'inv_items_status_check');

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.index(['branch_id', 'status'], 'inv_items_branch_status_idx');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

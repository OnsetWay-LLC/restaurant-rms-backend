import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

const MOVEMENT_TYPES = [
  'receive',
  'issue',
  'transfer',
  'adjustment',
  'waste',
  'count',
];

/*
 * RCP part B-4a — prep batch production (decision 2026-10-11, option A):
 * preparing a batch takes the ingredients out of stock and puts the
 * prepared product in as a new batch at the cost of what was consumed.
 *
 * - inv_stock_movements gets the movement type 'production'
 *   (decision 2026-10-12).
 * - rcp_production_batches: one row per prepared batch.
 * - rcp_production_lines: what each batch consumed (copied from the
 *   movements, for display).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_movements
    DROP CONSTRAINT chk_inv_stock_movements_type,
    ADD CONSTRAINT chk_inv_stock_movements_type
    CHECK (movement_type IN (${[...MOVEMENT_TYPES, 'production']
      .map((type) => `'${type}'`)
      .join(', ')}))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_production_batches', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('production_no', 40).notNullable().unique();
      table
        .uuid('recipe_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipes`)
        .onDelete('RESTRICT');
      table
        .uuid('version_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipe_versions`)
        .onDelete('RESTRICT');
      table
        .uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('warehouse_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.warehouses`)
        .onDelete('RESTRICT');
      table
        .uuid('output_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      /* in the recipe yield unit */
      table.decimal('planned_qty', 18, 4).notNullable();
      table.decimal('actual_qty', 18, 4).notNullable();
      table
        .uuid('qty_uom_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.uom_units`)
        .onDelete('RESTRICT');
      /* actual output in the item base unit (what entered stock) */
      table.decimal('output_base_qty', 18, 4).notNullable();
      table.decimal('yield_pct', 7, 2).notNullable();
      table.decimal('total_cost', 18, 4).notNullable();
      /* per item base unit */
      table.decimal('unit_cost', 18, 4).notNullable();
      table.boolean('cost_complete').notNullable();
      table.uuid('inv_batch_id').nullable();
      table.uuid('location_id').nullable();
      table.date('expiry_date').notNullable();
      table.string('notes', 500).nullable();
      /* optional Idempotency-Key of the request */
      table.string('client_key', 100).nullable().unique();
      table.uuid('produced_by').nullable();
      table
        .timestamp('produced_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['recipe_id', 'produced_at'], 'idx_rcp_production_recipe');
      table.index(
        ['warehouse_id', 'produced_at'],
        'idx_rcp_production_warehouse',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_production_batches
    ADD CONSTRAINT chk_rcp_production_qty CHECK (planned_qty > 0 AND actual_qty > 0 AND output_base_qty > 0),
    ADD CONSTRAINT chk_rcp_production_cost CHECK (total_cost >= 0 AND unit_cost >= 0);
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_production_lines', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('production_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_production_batches`)
        .onDelete('CASCADE');
      table
        .uuid('inventory_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      /* base unit, positive */
      table.decimal('base_qty', 18, 4).notNullable();
      table.decimal('total_cost', 18, 4).notNullable();
      table.integer('sort_order').notNullable().defaultTo(0);
      table.index(['production_id'], 'idx_rcp_production_lines_batch');
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_production_lines');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_production_batches');

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_movements
    DROP CONSTRAINT chk_inv_stock_movements_type,
    ADD CONSTRAINT chk_inv_stock_movements_type
    CHECK (movement_type IN (${MOVEMENT_TYPES.map((type) => `'${type}'`).join(', ')}))
  `);
}

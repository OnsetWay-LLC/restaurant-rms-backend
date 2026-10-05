import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-INV-007 / BR-INV-11 — stock counts.
 *
 * Project decisions:
 * - Lines are per item + shelf + batch (stock is tracked that way).
 * - A full count freezes the warehouse until it is posted or cancelled
 *   (FR-WHS-012); a spot count does not freeze, and its expected
 *   quantity is re-read when it is posted (SRS option).
 * - No variance threshold (team lead): posting always needs
 *   inv.count.approve.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_stock_counts', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.string('count_number', 30)
        .notNullable()
        .unique('uq_inv_stock_counts_number');

      t.uuid('warehouse_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.warehouses`)
        .onDelete('RESTRICT');

      t.uuid('branch_id').nullable();

      t.string('count_type', 10).notNullable();

      /*
       * Spot count limited to one shelf (optional).
       */
      t.uuid('location_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('RESTRICT');

      t.string('status', 20).notNullable().defaultTo('open');
      t.boolean('froze_warehouse').notNullable().defaultTo(false);
      t.string('notes', 500).nullable();

      t.decimal('total_variance_value', 18, 4).nullable();

      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('created_by').nullable();
      t.timestamp('posted_at', { useTz: true }).nullable();
      t.uuid('posted_by').nullable();
      t.timestamp('cancelled_at', { useTz: true }).nullable();
      t.uuid('cancelled_by').nullable();
      t.string('cancel_reason', 500).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_counts
    ADD CONSTRAINT chk_inv_stock_counts_type CHECK (count_type IN ('full', 'spot')),
    ADD CONSTRAINT chk_inv_stock_counts_status CHECK (
      status IN ('open', 'posted', 'cancelled')
    )
  `);

  /*
   * FR-INV-007 — 409 COUNT_ALREADY_OPEN: one open count per warehouse.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_counts_open
    ON ${APP_SCHEMA}.inv_stock_counts (warehouse_id)
    WHERE status = 'open'
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_stock_count_lines', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.uuid('count_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_stock_counts`)
        .onDelete('CASCADE');

      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');

      /*
       * NULL = stock from before shelves / without batch.
       */
      t.uuid('location_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('RESTRICT');

      t.uuid('batch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_batches`)
        .onDelete('RESTRICT');

      t.decimal('expected_qty', 18, 4).notNullable();
      t.decimal('counted_qty', 18, 4).nullable();
      t.decimal('variance_qty', 18, 4).nullable();
      t.decimal('variance_value', 18, 4).nullable();

      t.timestamp('counted_at', { useTz: true }).nullable();
      t.uuid('counted_by').nullable();

      t.uuid('adjustment_group_id').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_count_lines
    ADD CONSTRAINT chk_inv_stock_count_lines_counted CHECK (
      counted_qty IS NULL OR counted_qty >= 0
    )
  `);

  /*
   * One line per item + shelf + batch (NULL shelf / batch included).
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_count_lines_key
    ON ${APP_SCHEMA}.inv_stock_count_lines (
      count_id,
      item_id,
      COALESCE(location_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(batch_id, '00000000-0000-0000-0000-000000000000'::uuid)
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('inv_stock_count_lines');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('inv_stock_counts');
}

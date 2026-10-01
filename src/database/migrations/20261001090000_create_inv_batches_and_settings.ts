import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-INV-003 / FR-INV-004 — batches, expiry and FEFO.
 *
 * Project decisions (team lead, 2026-09-30):
 * - Every item is batch-tracked: every receipt creates a batch with
 *   an expiry date (requires_batch_tracking is always true).
 * - Near-expiry alert days come from inventory settings.
 * - Negative stock is allowed only when BOTH the restaurant setting
 *   and the item flag allow it (overrides SRS DEC-FUNC-02).
 *
 * Project adaptations:
 * - A batch is not tied to one warehouse: its quantity per warehouse
 *   is SUM(qty_signed) of its movements (balance stays calculated).
 * - Batch status is computed on read (no daily job / stored status);
 *   only the manual "blocked" flag is stored.
 */
export async function up(knex: Knex): Promise<void> {
  /*
   * Inventory settings — exactly one row.
   */
  await knex.schema.withSchema(APP_SCHEMA).createTable('inv_settings', (t) => {
    t.smallint('id').primary().defaultTo(1);

    t.boolean('allow_negative_stock').notNullable().defaultTo(false);

    t.integer('near_expiry_alert_days').notNullable().defaultTo(30);

    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_settings
    ADD CONSTRAINT chk_inv_settings_single_row CHECK (id = 1),
    ADD CONSTRAINT chk_inv_settings_near_expiry_days
      CHECK (near_expiry_alert_days BETWEEN 0 AND 3650)
  `);

  await knex(`${APP_SCHEMA}.inv_settings`).insert({ id: 1 });

  /*
   * Items: per-item negative stock flag; batch tracking always on.
   */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.boolean('allow_negative_stock').notNullable().defaultTo(false);
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_items
    ALTER COLUMN requires_batch_tracking SET DEFAULT true
  `);

  await knex(`${APP_SCHEMA}.inv_items`).update({
    requires_batch_tracking: true,
  });

  /*
   * FR-INV-003 — inv_batch (SRS), plural per project convention.
   */
  await knex.schema.withSchema(APP_SCHEMA).createTable('inv_batches', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    t.uuid('item_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.inv_items`)
      .onDelete('RESTRICT');

    /*
     * Not unique: the same supplier batch number may arrive again.
     */
    t.string('batch_no', 100).notNullable();
    t.string('supplier_batch_ref', 100).nullable();

    t.date('expiry_date').notNullable();

    t.timestamp('received_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    /*
     * Quantity in the item base unit when the batch was created.
     */
    t.decimal('qty_received', 18, 4).notNullable();

    /*
     * FR-INV-006 (costing) fills this in the next phase.
     */
    t.decimal('unit_cost', 18, 4).nullable();

    /*
     * Where the batch came from (receive / adjustment).
     */
    t.string('source_type', 30).notNullable();

    t.boolean('is_blocked').notNullable().defaultTo(false);
    t.string('blocked_reason', 500).nullable();
    t.timestamp('blocked_at', { useTz: true }).nullable();
    t.uuid('blocked_by').nullable();

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_batches
    ADD CONSTRAINT chk_inv_batches_qty_received CHECK (qty_received > 0),
    ADD CONSTRAINT chk_inv_batches_unit_cost
      CHECK (unit_cost IS NULL OR unit_cost >= 0),
    ADD CONSTRAINT chk_inv_batches_blocked_data
      CHECK (NOT is_blocked OR blocked_at IS NOT NULL)
  `);

  /*
   * FEFO lookup order (SRS idx_inv_batch_fefo).
   */
  await knex.raw(`
    CREATE INDEX idx_inv_batches_fefo
    ON ${APP_SCHEMA}.inv_batches (item_id, expiry_date, received_at)
  `);

  /*
   * Movements: batch link, request group and free-text reason.
   * (ADD COLUMN is not blocked by the append-only row trigger.)
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.uuid('batch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_batches`)
        .onDelete('RESTRICT');

      /*
       * One API request = one group. A FEFO issue split over several
       * batches produces several rows with the same group id.
       */
      t.uuid('movement_group_id').nullable();

      /*
       * FEFO override reason (BR-INV-06) until audit_log exists.
       */
      t.string('reason', 500).nullable();
    });

  await knex.raw(`
    CREATE INDEX idx_inv_stock_movements_batch_wh
    ON ${APP_SCHEMA}.inv_stock_movements (batch_id, warehouse_id)
    WHERE batch_id IS NOT NULL
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_stock_movements_group
    ON ${APP_SCHEMA}.inv_stock_movements (movement_group_id)
    WHERE movement_group_id IS NOT NULL
  `);

  /*
   * DUPLICATE_SOURCE_REFERENCE must count one request, not every
   * FEFO row. Only the first row of a group carries the
   * Idempotency-Key, so the index is limited to those rows.
   */
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_inv_stock_movements_source_ref
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_movements_source_ref
    ON ${APP_SCHEMA}.inv_stock_movements (source_type, source_ref_id)
    WHERE source_ref_id IS NOT NULL
      AND movement_type = 'issue'
      AND client_generated_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_inv_stock_movements_source_ref
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_movements_source_ref
    ON ${APP_SCHEMA}.inv_stock_movements (source_type, source_ref_id)
    WHERE source_ref_id IS NOT NULL
      AND movement_type = 'issue'
  `);

  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.idx_inv_stock_movements_group
  `);

  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.idx_inv_stock_movements_batch_wh
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.dropColumn('reason');
      t.dropColumn('movement_group_id');
      t.dropColumn('batch_id');
    });

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('inv_batches');

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_items
    ALTER COLUMN requires_batch_tracking SET DEFAULT false
  `);

  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.dropColumn('allow_negative_stock');
  });

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('inv_settings');
}

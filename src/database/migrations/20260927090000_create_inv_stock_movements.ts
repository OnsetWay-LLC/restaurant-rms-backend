import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'inv_stock_movements';

/*
 * FR-INV-001 — Immutable append-only stock ledger (SRS: inv_stock_movement).
 *
 * Project adaptations (approved):
 * - Plural table name (project convention).
 * - No tenant_id / RLS (DB-per-restaurant).
 * - warehouse_id replaces from_location_id / to_location_id
 *   (inv_stock_location is not implemented; warehouses are).
 * - branch_id is copied from the warehouse; NULL for the parent warehouse.
 * - batch_id deferred with FR-INV-003 (inv_batch not implemented).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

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
      .uuid('item_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.inv_items`)
      .onDelete('RESTRICT');

    table.string('movement_type', 20).notNullable();

    /*
     * FR-INV-005 — quantity and unit as entered by the user.
     */
    table.decimal('qty_entered', 18, 4).notNullable();

    table
      .uuid('uom_entered_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.uom_units`)
      .onDelete('RESTRICT');

    /*
     * FR-INV-002 / FR-INV-005 — signed quantity in the item base unit.
     * Balance = SUM(qty_signed).
     */
    table.decimal('qty_signed', 18, 4).notNullable();

    /*
     * Costing is a later phase (FR-INV-006); nullable for now.
     */
    table.decimal('unit_cost', 18, 4).nullable();
    table.decimal('total_cost', 18, 4).nullable();

    table.uuid('transfer_group_id').nullable();

    /*
     * BR-INV-02 — corrections only via a new reversing movement.
     */
    table
      .uuid('reversed_movement_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('RESTRICT');

    table.string('source_type', 30).notNullable();
    table.uuid('source_ref_id').nullable();
    table.uuid('external_document_ref').nullable();

    /*
     * Stores the Idempotency-Key of the POST request.
     */
    table.uuid('client_generated_id').nullable();
    table.integer('local_seq').nullable();

    table.uuid('approved_by').nullable();

    table
      .timestamp('server_received_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('client_occurred_at', { useTz: true }).nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.uuid('created_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_inv_stock_movements_type
    CHECK (
      movement_type IN (
        'receive',
        'issue',
        'transfer',
        'adjustment',
        'waste',
        'count'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_inv_stock_movements_qty_entered
    CHECK (qty_entered <> 0)
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_stock_movements_item_time
    ON ${APP_SCHEMA}.${TABLE_NAME} (item_id, warehouse_id, server_received_at)
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_stock_movements_branch_item
    ON ${APP_SCHEMA}.${TABLE_NAME} (branch_id, item_id)
  `);

  /*
   * Idempotency-Key: one movement per key.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_movements_client_gen
    ON ${APP_SCHEMA}.${TABLE_NAME} (client_generated_id)
    WHERE client_generated_id IS NOT NULL
  `);

  /*
   * FR-INV-001 — 409 DUPLICATE_SOURCE_REFERENCE (same as SRS index).
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_movements_source_ref
    ON ${APP_SCHEMA}.${TABLE_NAME} (source_type, source_ref_id)
    WHERE source_ref_id IS NOT NULL
      AND movement_type = 'issue'
  `);

  /*
   * A movement can be reversed only once.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_movements_reversed
    ON ${APP_SCHEMA}.${TABLE_NAME} (reversed_movement_id)
    WHERE reversed_movement_id IS NOT NULL
  `);

  /*
   * FR-INV-001 / BR-INV-01 — the ledger is append-only.
   * Any UPDATE or DELETE is rejected at the database level.
   */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.inv_stock_movements_block_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'MOVEMENT_IMMUTABLE: inv_stock_movements is append-only'
        USING ERRCODE = 'P0001';
    END;
    $$
  `);

  await knex.raw(`
    CREATE TRIGGER trg_inv_stock_movements_immutable
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.${TABLE_NAME}
    FOR EACH ROW
    EXECUTE FUNCTION ${APP_SCHEMA}.inv_stock_movements_block_mutation()
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);

  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.inv_stock_movements_block_mutation()`,
  );
}

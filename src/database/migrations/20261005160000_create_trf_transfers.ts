import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * TRF — transfers between warehouses by vouchers.
 *
 * Team lead decisions: one in-transit warehouse for the restaurant
 * (SYS-TRANSIT), single approval level, destination stock increases on
 * receipt (each receipt voucher posts at once).
 *
 * draft → pending_approval → approved → in_transit → received → closed
 *   reject → draft · cancel (before issue) → cancelled
 *   recall (nothing received yet) → cancelled · reverse (closed) → reversed
 *
 * Vouchers (BR-TRF-13 / 14 — gapless numbering per type and branch):
 *   TRQ request · GIV goods issue · GRV goods receipt · RTV return
 *   WOF write-off (classified variance) · REV reversal
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('trf_document_sequences', (t) => {
      t.string('doc_type', 5).notNullable();
      t.string('branch_key', 40).notNullable();
      t.integer('last_no').notNullable().defaultTo(0);
      t.primary(['doc_type', 'branch_key']);
    });

  await knex.schema.withSchema(APP_SCHEMA).createTable('trf_templates', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('name', 150).notNullable();
    t.uuid('source_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');
    t.uuid('destination_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');
    t.jsonb('lines').notNullable();
    t.string('notes', 500).nullable();
    t.boolean('is_active').notNullable().defaultTo(true);
    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('deleted_at', { useTz: true }).nullable();
    t.uuid('deleted_by').nullable();
  });

  await knex.schema.withSchema(APP_SCHEMA).createTable('trf_transfers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('transfer_number', 40)
      .notNullable()
      .unique('uq_trf_transfers_number');

    t.uuid('source_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');
    t.uuid('destination_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');
    t.uuid('source_branch_id').nullable();
    t.uuid('destination_branch_id').nullable();

    t.string('status', 20).notNullable().defaultTo('draft');
    t.string('notes', 500).nullable();
    t.uuid('template_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.trf_templates`)
      .onDelete('SET NULL');

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
    t.timestamp('submitted_at', { useTz: true }).nullable();
    t.uuid('submitted_by').nullable();
    t.timestamp('approved_at', { useTz: true }).nullable();
    t.uuid('approved_by').nullable();
    t.timestamp('rejected_at', { useTz: true }).nullable();
    t.uuid('rejected_by').nullable();
    t.string('rejection_reason', 500).nullable();
    t.timestamp('cancelled_at', { useTz: true }).nullable();
    t.uuid('cancelled_by').nullable();
    t.string('cancel_reason', 500).nullable();
    t.timestamp('issued_at', { useTz: true }).nullable();
    t.uuid('issued_by').nullable();
    t.timestamp('received_at', { useTz: true }).nullable();
    t.timestamp('closed_at', { useTz: true }).nullable();
    t.uuid('closed_by').nullable();
    t.timestamp('reversed_at', { useTz: true }).nullable();
    t.uuid('reversed_by').nullable();
    t.string('reverse_reason', 500).nullable();

    /*
     * FR-TRF-009 — shipment data.
     */
    t.string('carrier_name', 150).nullable();
    t.string('vehicle_no', 50).nullable();
    t.string('driver_name', 150).nullable();
    t.string('driver_phone', 30).nullable();
    t.string('tracking_ref', 100).nullable();
    t.timestamp('expected_arrival_at', { useTz: true }).nullable();
    t.string('shipment_notes', 500).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_transfers
    ADD CONSTRAINT chk_trf_transfers_status CHECK (
      status IN ('draft', 'pending_approval', 'approved', 'in_transit',
                 'received', 'closed', 'cancelled', 'reversed')
    ),
    ADD CONSTRAINT chk_trf_transfers_warehouses CHECK (
      source_warehouse_id <> destination_warehouse_id
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_transfers_status
    ON ${APP_SCHEMA}.trf_transfers (status, created_at)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('trf_transfer_lines', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('transfer_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.trf_transfers`)
        .onDelete('CASCADE');
      t.integer('line_no').notNullable();

      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');

      t.decimal('qty_entered', 18, 4).notNullable();
      t.uuid('uom_entered_id').notNullable();

      /*
       * Quantities in the item base unit.
       */
      t.decimal('requested_qty', 18, 4).notNullable();

      /*
       * Optional: a fixed batch / source shelf; otherwise FEFO.
       */
      t.uuid('batch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_batches`)
        .onDelete('RESTRICT');
      t.uuid('from_location_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('RESTRICT');

      t.string('notes', 500).nullable();

      t.decimal('reserved_qty', 18, 4).notNullable().defaultTo(0);
      t.decimal('issued_qty', 18, 4).notNullable().defaultTo(0);
      t.string('short_reason', 500).nullable();
      t.decimal('received_qty', 18, 4).notNullable().defaultTo(0);
      t.decimal('rejected_qty', 18, 4).notNullable().defaultTo(0);
      t.string('rejection_reason', 30).nullable();
      t.decimal('returned_qty', 18, 4).notNullable().defaultTo(0);
      t.decimal('written_off_qty', 18, 4).notNullable().defaultTo(0);

      t.unique(['transfer_id', 'line_no'], {
        indexName: 'uq_trf_transfer_lines_no',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_transfer_lines
    ADD CONSTRAINT chk_trf_transfer_lines_qty CHECK (
      requested_qty > 0
      AND reserved_qty >= 0
      AND issued_qty >= 0
      AND received_qty >= 0
      AND rejected_qty >= 0
      AND returned_qty >= 0
      AND written_off_qty >= 0
      AND received_qty + returned_qty + written_off_qty <= issued_qty
    )
  `);

  await knex.schema.withSchema(APP_SCHEMA).createTable('trf_vouchers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('transfer_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.trf_transfers`)
      .onDelete('RESTRICT');
    t.string('voucher_type', 5).notNullable();
    t.string('voucher_number', 40)
      .notNullable()
      .unique('uq_trf_vouchers_number');
    t.uuid('branch_id').nullable();
    t.string('notes', 500).nullable();
    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_vouchers
    ADD CONSTRAINT chk_trf_vouchers_type CHECK (
      voucher_type IN ('GIV', 'GRV', 'RTV', 'WOF', 'REV')
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_vouchers_transfer
    ON ${APP_SCHEMA}.trf_vouchers (transfer_id, created_at)
  `);

  /*
   * One row per transfer line + batch moved by a voucher.
   * location_id = the shelf on the non-transit side.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('trf_voucher_lines', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('voucher_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.trf_vouchers`)
        .onDelete('RESTRICT');
      t.uuid('transfer_line_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.trf_transfer_lines`)
        .onDelete('RESTRICT');
      t.uuid('batch_id').nullable();
      t.uuid('location_id').nullable();
      t.decimal('qty', 18, 4).notNullable();
      t.decimal('unit_cost', 18, 4).nullable();
      t.uuid('movement_group_id').nullable();
      t.string('variance_type', 30).nullable();
      t.string('notes', 500).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_voucher_lines
    ADD CONSTRAINT chk_trf_voucher_lines_qty CHECK (qty > 0)
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_voucher_lines_line
    ON ${APP_SCHEMA}.trf_voucher_lines (transfer_line_id)
  `);

  /*
   * FR-TRF-021 — history of the request (document chain).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('trf_transfer_events', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('transfer_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.trf_transfers`)
        .onDelete('CASCADE');
      t.string('event_type', 30).notNullable();
      t.string('from_status', 20).nullable();
      t.string('to_status', 20).nullable();
      t.uuid('voucher_id').nullable();
      t.string('notes', 500).nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('created_by').nullable();
    });

  await knex.raw(`
    CREATE INDEX idx_trf_transfer_events_transfer
    ON ${APP_SCHEMA}.trf_transfer_events (transfer_id, created_at)
  `);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'trf_transfer_events',
    'trf_voucher_lines',
    'trf_vouchers',
    'trf_transfer_lines',
    'trf_transfers',
    'trf_templates',
    'trf_document_sequences',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Inventory vouchers (project decision 2026-10-06):
 * - Voucher types are a list managed by the owner (seeded defaults +
 *   owner additions). Each type has a direction (in / out) and a base
 *   effect that decides the stock movement and the journal entry:
 *     out: issue (COGS) · waste (waste expense) · adjustment
 *     in:  purchase (supplier) · opening (opening balances) · adjustment
 * - A voucher is a numbered document with lines: draft → posted
 *   (same user may post) · draft → cancelled · posted → reversed.
 * - Numbering: IN-/OUT-{branch code}-000001, gapless per direction and
 *   branch.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_document_sequences', (t) => {
      t.string('doc_type', 10).notNullable();
      t.string('branch_key', 40).notNullable();
      t.integer('last_no').notNullable().defaultTo(0);
      t.primary(['doc_type', 'branch_key']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_voucher_types', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('code', 30).notNullable().unique('uq_inv_voucher_types_code');
      t.string('name', 100).notNullable();
      t.string('direction', 3).notNullable();
      t.string('base_effect', 20).notNullable();
      t.boolean('is_system').notNullable().defaultTo(false);
      t.boolean('is_active').notNullable().defaultTo(true);
      t.integer('sort_order').notNullable().defaultTo(0);
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('created_by').nullable();
      t.timestamp('updated_at', { useTz: true }).nullable();
      t.uuid('updated_by').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_voucher_types
    ADD CONSTRAINT chk_inv_voucher_types_effect CHECK (
      (direction = 'out' AND base_effect IN ('issue', 'waste', 'adjustment'))
      OR (direction = 'in' AND base_effect IN ('purchase', 'opening', 'adjustment'))
    )
  `);

  await knex.schema.withSchema(APP_SCHEMA).createTable('inv_vouchers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('voucher_number', 40)
      .notNullable()
      .unique('uq_inv_vouchers_number');
    t.string('direction', 3).notNullable();

    t.uuid('voucher_type_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.inv_voucher_types`)
      .onDelete('RESTRICT');

    t.uuid('warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');
    t.uuid('branch_id').nullable();

    t.uuid('supplier_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.pur_suppliers`)
      .onDelete('RESTRICT');

    t.string('reference_no', 100).nullable();
    t.string('notes', 500).nullable();
    t.string('status', 20).notNullable().defaultTo('draft');

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
    t.timestamp('posted_at', { useTz: true }).nullable();
    t.uuid('posted_by').nullable();
    t.timestamp('cancelled_at', { useTz: true }).nullable();
    t.uuid('cancelled_by').nullable();
    t.string('cancel_reason', 500).nullable();
    t.timestamp('reversed_at', { useTz: true }).nullable();
    t.uuid('reversed_by').nullable();
    t.string('reverse_reason', 500).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_vouchers
    ADD CONSTRAINT chk_inv_vouchers_direction CHECK (direction IN ('in', 'out')),
    ADD CONSTRAINT chk_inv_vouchers_status CHECK (
      status IN ('draft', 'posted', 'cancelled', 'reversed')
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_vouchers_list
    ON ${APP_SCHEMA}.inv_vouchers (direction, status, created_at)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_voucher_lines', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('voucher_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_vouchers`)
        .onDelete('CASCADE');
      t.integer('line_no').notNullable();

      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');

      t.decimal('qty', 18, 4).notNullable();
      t.uuid('uom_id').notNullable();

      t.uuid('location_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('RESTRICT');

      /*
       * Out / adjustment in: an existing batch (optional).
       * Purchase / opening / adjustment in: a new batch.
       */
      t.uuid('batch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_batches`)
        .onDelete('RESTRICT');
      t.string('batch_no', 100).nullable();
      t.date('expiry_date').nullable();
      t.decimal('unit_cost', 18, 4).nullable();
      t.string('notes', 500).nullable();

      /*
       * Filled when posted.
       */
      t.uuid('movement_group_id').nullable();
      t.decimal('total_cost', 18, 4).nullable();

      t.unique(['voucher_id', 'line_no'], {
        indexName: 'uq_inv_voucher_lines_no',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_voucher_lines
    ADD CONSTRAINT chk_inv_voucher_lines_qty CHECK (qty > 0),
    ADD CONSTRAINT chk_inv_voucher_lines_cost CHECK (unit_cost IS NULL OR unit_cost >= 0)
  `);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'inv_voucher_lines',
    'inv_vouchers',
    'inv_voucher_types',
    'inv_document_sequences',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
}

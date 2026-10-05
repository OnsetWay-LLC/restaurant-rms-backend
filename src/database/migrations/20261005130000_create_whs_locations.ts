import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * WHS phase — storage kinds, system warehouses and shelves.
 *
 * Project decisions (team lead / owner, 2026-09-30 → 10-01):
 * - `warehouses` stays the only location table for stock; shelves
 *   (`whs_locations`) live inside a warehouse (extension of FR-INV-012).
 * - Shelves are mandatory: every new movement is on a shelf. Movements
 *   from before shelves keep location_id NULL = "unassigned" (the
 *   movement ledger is append-only, so history is not rewritten).
 * - One in-transit warehouse and one scrap warehouse for the whole
 *   restaurant (FR-WHS-010 / 011), created here as system warehouses.
 */
export async function up(knex: Knex): Promise<void> {
  /*
   * FR-WHS-001 — storage kind (the existing warehouse_type column is the
   * parent/child hierarchy and stays as is).
   */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('warehouses', (t) => {
    t.string('storage_kind', 20).notNullable().defaultTo('general');
    t.boolean('is_system').notNullable().defaultTo(false);
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.warehouses
    ADD CONSTRAINT chk_warehouses_storage_kind CHECK (
      storage_kind IN (
        'general', 'cold_storage', 'freezer', 'kitchen_prep',
        'in_transit', 'scrap'
      )
    ),
    ADD CONSTRAINT chk_warehouses_system_kind CHECK (
      is_system = (storage_kind IN ('in_transit', 'scrap'))
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_warehouses_system_kind
    ON ${APP_SCHEMA}.warehouses (storage_kind)
    WHERE is_system
  `);

  /*
   * Shelves.
   */
  await knex.schema.withSchema(APP_SCHEMA).createTable('whs_locations', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    t.uuid('warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');

    t.string('code', 30).notNullable();
    t.string('name', 100).notNullable();
    t.boolean('is_active').notNullable().defaultTo(true);

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();

    t.unique(['warehouse_id', 'code'], {
      indexName: 'uq_whs_locations_warehouse_code',
    });
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.uuid('location_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('RESTRICT');
    });

  await knex.raw(`
    CREATE INDEX idx_inv_stock_movements_location
    ON ${APP_SCHEMA}.inv_stock_movements (warehouse_id, location_id, item_id)
  `);

  /*
   * Default shelf of an item in a warehouse (receipts without a shelf
   * go there).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_item_default_locations', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('CASCADE');

      t.uuid('warehouse_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.warehouses`)
        .onDelete('CASCADE');

      t.uuid('location_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.whs_locations`)
        .onDelete('CASCADE');

      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('updated_by').nullable();

      t.unique(['item_id', 'warehouse_id'], {
        indexName: 'uq_inv_item_default_locations_item_warehouse',
      });
    });

  /*
   * System warehouses (one each for the restaurant) + one shelf each.
   */
  await knex.raw(`
    INSERT INTO ${APP_SCHEMA}.warehouses
      (restaurant_profile_id, branch_id, code, name, warehouse_type,
       storage_kind, is_system)
    SELECT rp.id, NULL, v.code, v.name, 'parent', v.kind, true
      FROM ${APP_SCHEMA}.restaurant_profile rp
     CROSS JOIN (VALUES
       ('SYS-TRANSIT', 'بضاعة بالطريق', 'in_transit'),
       ('SYS-SCRAP', 'مستودع التالف', 'scrap')
     ) AS v(code, name, kind)
    ON CONFLICT DO NOTHING
  `);

  await knex.raw(`
    INSERT INTO ${APP_SCHEMA}.whs_locations (warehouse_id, code, name)
    SELECT w.id, 'A', 'رف افتراضي'
      FROM ${APP_SCHEMA}.warehouses w
     WHERE w.is_system
    ON CONFLICT DO NOTHING
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('inv_item_default_locations');

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.dropColumn('location_id');
    });

  await knex.raw(`
    DELETE FROM ${APP_SCHEMA}.whs_locations
     WHERE warehouse_id IN (
       SELECT id FROM ${APP_SCHEMA}.warehouses WHERE is_system
     )
  `);

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('whs_locations');

  await knex.raw(`DELETE FROM ${APP_SCHEMA}.warehouses WHERE is_system`);

  await knex.schema.withSchema(APP_SCHEMA).alterTable('warehouses', (t) => {
    t.dropColumn('is_system');
    t.dropColumn('storage_kind');
  });
}

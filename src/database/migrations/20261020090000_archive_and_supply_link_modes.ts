import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Post-test changes (2026-10-20, Pending_Changes A + D):
 * - archived_at on the entities that get DELETE: a record with history
 *   is archived (hidden from lists and pickers, kept for history);
 *   an unused one is deleted. inv_items keeps its status 'archived'.
 * - Supply links: origin (auto / manual), supplier-source links
 *   (a specific supplier or "any supplier"), and the owner's mode
 *   (automatic / manual) in inv_settings.
 */
const ARCHIVABLE = [
  'sec_users',
  'sec_roles',
  'branches',
  'warehouses',
  'whs_locations',
  'org_departments',
  'hr_positions',
  'pur_suppliers',
];

export async function up(knex: Knex): Promise<void> {
  for (const table of ARCHIVABLE) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.timestamp('archived_at', { useTz: true }).nullable();
    });
  }

  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_settings', (t) => {
    t.string('supply_link_mode', 10).notNullable().defaultTo('automatic');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_settings
    ADD CONSTRAINT chk_inv_settings_supply_link_mode
      CHECK (supply_link_mode IN ('automatic', 'manual'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('warehouse_supply_links', (t) => {
      t.string('source_type', 10).notNullable().defaultTo('warehouse');
      t.uuid('source_supplier_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.pur_suppliers`)
        .onDelete('CASCADE');
      t.string('origin', 10).notNullable().defaultTo('manual');
      t.uuid('created_by').nullable();
      t.uuid('updated_by').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.warehouse_supply_links
      ALTER COLUMN source_warehouse_id DROP NOT NULL,
      DROP CONSTRAINT uq_warehouse_supply_source_target,
      ADD CONSTRAINT chk_warehouse_supply_source_type
        CHECK (source_type IN ('warehouse', 'supplier')),
      ADD CONSTRAINT chk_warehouse_supply_origin
        CHECK (origin IN ('auto', 'manual')),
      ADD CONSTRAINT chk_warehouse_supply_source CHECK (
        (source_type = 'warehouse'
          AND source_warehouse_id IS NOT NULL
          AND source_supplier_id IS NULL)
        OR
        (source_type = 'supplier' AND source_warehouse_id IS NULL)
      )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_warehouse_supply_wh_wh
    ON ${APP_SCHEMA}.warehouse_supply_links (source_warehouse_id, target_warehouse_id)
    WHERE source_type = 'warehouse'
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_warehouse_supply_supplier_wh
    ON ${APP_SCHEMA}.warehouse_supply_links (source_supplier_id, target_warehouse_id)
    WHERE source_type = 'supplier' AND source_supplier_id IS NOT NULL
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_warehouse_supply_any_supplier_wh
    ON ${APP_SCHEMA}.warehouse_supply_links (target_warehouse_id)
    WHERE source_type = 'supplier' AND source_supplier_id IS NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DELETE FROM ${APP_SCHEMA}.warehouse_supply_links
    WHERE source_type = 'supplier'
  `);
  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_warehouse_supply_wh_wh`,
  );
  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_warehouse_supply_supplier_wh`,
  );
  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_warehouse_supply_any_supplier_wh`,
  );
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.warehouse_supply_links
      DROP CONSTRAINT chk_warehouse_supply_source,
      DROP CONSTRAINT chk_warehouse_supply_origin,
      DROP CONSTRAINT chk_warehouse_supply_source_type,
      ALTER COLUMN source_warehouse_id SET NOT NULL,
      ADD CONSTRAINT uq_warehouse_supply_source_target
        UNIQUE (source_warehouse_id, target_warehouse_id)
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('warehouse_supply_links', (t) => {
      t.dropColumn('source_type');
      t.dropColumn('source_supplier_id');
      t.dropColumn('origin');
      t.dropColumn('created_by');
      t.dropColumn('updated_by');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_settings
    DROP CONSTRAINT chk_inv_settings_supply_link_mode
  `);
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_settings', (t) => {
    t.dropColumn('supply_link_mode');
  });

  for (const table of ARCHIVABLE) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.dropColumn('archived_at');
    });
  }
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Checklist item #1 (owner, 2026-10-26) — archiving a warehouse that
 * still has stock is a setup decision: each warehouse may name
 * another warehouse that receives its stock automatically when it
 * is archived. With no relocation warehouse configured, archiving a
 * warehouse that still has stock stays blocked (old behaviour).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('warehouses', (t) => {
    t.uuid('relocation_warehouse_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('SET NULL');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('warehouses', (t) => {
    t.dropColumn('relocation_warehouse_id');
  });
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-INV-009 / BR-INV-14 — reorder level and alerts.
 *
 * Project decisions:
 * - The policy is per item (inv_items.reorder_level / reorder_qty /
 *   reorder_uom_id, as entered). reorder_level_base = the level in the
 *   item base unit, used for the check.
 * - The balance is checked per branch (all its warehouses, system
 *   warehouses excluded); branch_id NULL = the parent (restaurant).
 * - One open alert per item + branch. Debounce (15 min) is deferred.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.decimal('reorder_level_base', 18, 4).nullable();
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('inv_reorder_alerts', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');

      t.uuid('branch_id').nullable();

      t.decimal('current_qty', 18, 4).notNullable();
      t.decimal('reorder_level', 18, 4).notNullable();

      t.string('status', 20).notNullable().defaultTo('open');

      t.timestamp('triggered_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).nullable();
      t.timestamp('resolved_at', { useTz: true }).nullable();
      t.string('resolved_reason', 50).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_reorder_alerts
    ADD CONSTRAINT chk_inv_reorder_alerts_status CHECK (
      status IN ('open', 'resolved')
    ),
    ADD CONSTRAINT chk_inv_reorder_alerts_resolved CHECK (
      (status = 'resolved') = (resolved_at IS NOT NULL)
    )
  `);

  /*
   * BR-INV-14 — no duplicate open alert.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_reorder_alerts_open
    ON ${APP_SCHEMA}.inv_reorder_alerts (
      item_id,
      COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
    )
    WHERE status = 'open'
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_reorder_alerts_branch_status
    ON ${APP_SCHEMA}.inv_reorder_alerts (branch_id, status)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('inv_reorder_alerts');

  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.dropColumn('reorder_level_base');
  });
}

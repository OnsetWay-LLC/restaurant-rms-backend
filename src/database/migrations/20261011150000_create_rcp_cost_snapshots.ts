import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-2 — cost snapshots (FR-RCP-008). The live cost is always
 * computed from the current inventory average cost; a snapshot keeps
 * the cost at approval time or on a manual recalculation, with the
 * full line breakdown. Never updated.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_cost_snapshots', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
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
      table.string('reason', 20).notNullable();
      table.decimal('cost_total', 18, 4).notNullable();
      table.decimal('cost_per_unit', 18, 4).notNullable();
      table.boolean('cost_complete').notNullable();
      table.jsonb('breakdown').notNullable();
      table.uuid('computed_by').nullable();
      table
        .timestamp('computed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(
        ['recipe_id', 'computed_at'],
        'idx_rcp_cost_snapshots_recipe',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_cost_snapshots
    ADD CONSTRAINT chk_rcp_cost_snapshots_reason CHECK (reason IN ('approval', 'manual_recalc'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_cost_snapshots');
}

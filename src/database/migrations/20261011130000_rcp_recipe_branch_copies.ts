import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-1b — branch copies (decision 2026-10-11): a branch can
 * change a head-office recipe for itself; the copy keeps a link to the
 * head-office recipe it came from.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipes', (table) => {
      table
        .uuid('source_recipe_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipes`)
        .onDelete('RESTRICT');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipes
    ADD CONSTRAINT chk_rcp_recipes_branch_copy
      CHECK ((branch_id IS NULL AND source_recipe_id IS NULL) OR (branch_id IS NOT NULL AND source_recipe_id IS NOT NULL));

    CREATE INDEX idx_rcp_versions_pending ON ${APP_SCHEMA}.rcp_recipe_versions (submitted_at)
      WHERE status = 'pending_approval';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.idx_rcp_versions_pending;
    ALTER TABLE ${APP_SCHEMA}.rcp_recipes DROP CONSTRAINT IF EXISTS chk_rcp_recipes_branch_copy;
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipes', (table) => {
      table.dropColumn('source_recipe_id');
    });
}

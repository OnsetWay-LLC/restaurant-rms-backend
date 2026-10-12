import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-4b — automatic 86 (FR-RCP-012 / BR-RCP-09).
 * - rcp_settings: how often the check runs (set by the owner in the
 *   kitchen settings, decision 2026-10-12) and when it last ran.
 * - rcp_recipes.auto_86_enabled: per menu recipe; the user who turned
 *   it on is the actor of the automatic 86 records.
 * - rcp_availability_check_log: every automatic 86 / back-on-sale.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_settings', (table) => {
      table.integer('auto_86_interval_minutes').notNullable().defaultTo(5);
      table.timestamp('auto_86_last_run_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_settings
    ADD CONSTRAINT chk_rcp_settings_auto_86_interval CHECK (auto_86_interval_minutes BETWEEN 1 AND 1440);
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipes', (table) => {
      table.boolean('auto_86_enabled').notNullable().defaultTo(false);
      table.uuid('auto_86_updated_by').nullable();
      table.timestamp('auto_86_updated_at', { useTz: true }).nullable();
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_availability_check_log', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('recipe_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipes`)
        .onDelete('CASCADE');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      table.uuid('menu_item_id').notNullable();
      /* disabled = 86'd automatically, enabled = back on sale */
      table.string('action_taken', 20).notNullable();
      /* the mnu_item_suspensions row opened / closed */
      table.uuid('suspension_id').nullable();
      /* first missing ingredient and how much is missing for one portion */
      table.uuid('ingredient_id').nullable();
      table.decimal('shortfall_qty', 18, 4).nullable();
      table.jsonb('missing').notNullable().defaultTo('[]');
      table.string('trigger', 20).notNullable();
      table
        .timestamp('checked_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(
        ['recipe_id', 'checked_at'],
        'idx_rcp_availability_log_recipe',
      );
      table.index(['suspension_id'], 'idx_rcp_availability_log_suspension');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_availability_check_log
    ADD CONSTRAINT chk_rcp_availability_log_action CHECK (action_taken IN ('disabled', 'enabled')),
    ADD CONSTRAINT chk_rcp_availability_log_trigger CHECK (trigger IN ('schedule', 'manual', 'production', 'setting'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_availability_check_log');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipes', (table) => {
      table.dropColumn('auto_86_enabled');
      table.dropColumn('auto_86_updated_by');
      table.dropColumn('auto_86_updated_at');
    });
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_settings DROP CONSTRAINT IF EXISTS chk_rcp_settings_auto_86_interval;
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_settings', (table) => {
      table.dropColumn('auto_86_interval_minutes');
      table.dropColumn('auto_86_last_run_at');
    });
}

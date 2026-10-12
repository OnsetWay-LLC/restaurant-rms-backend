import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-4b — spec card (FR-RCP-014): plating photo, plating
 * instructions (Arabic / English), serving vessel and prep / cook time,
 * one card per recipe version. A new version starts with a copy of the
 * card of the version it came from.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_spec_cards', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('version_id')
        .notNullable()
        .unique()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipe_versions`)
        .onDelete('CASCADE');
      /* relative path under uploads/ (recipes/spec-cards/...) */
      table.string('photo_path', 300).nullable();
      table.text('plating_instructions_ar').nullable();
      table.text('plating_instructions_en').nullable();
      table.string('serving_vessel', 150).nullable();
      table.integer('prep_time_minutes').nullable();
      table.integer('cook_time_minutes').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_spec_cards
    ADD CONSTRAINT chk_rcp_spec_cards_times CHECK (
      (prep_time_minutes IS NULL OR prep_time_minutes BETWEEN 0 AND 1440) AND
      (cook_time_minutes IS NULL OR cook_time_minutes BETWEEN 0 AND 1440)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('rcp_spec_cards');
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Frontend issues (2026-10-20), the "later" items done now:
 * - 2.2 item image gallery (mnu_item_images). The item keeps image_path
 *   = the primary image, so image_url does not change for anyone.
 * - 2.7 sale schedule on a category (mnu_category_availability); an item
 *   without its own schedule follows its category (or nearest parent).
 * - 3.2 branch copy: the head-office version it was copied from
 *   (rcp_recipes.source_version_id) to tell when it is out of date.
 */
export async function up(knex: Knex): Promise<void> {
  /* ---------------- 2.2 gallery ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_images', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      t.string('image_path', 300).notNullable();
      t.string('image_mime', 50).notNullable();
      t.integer('sort_order').notNullable().defaultTo(0);
      t.boolean('is_primary').notNullable().defaultTo(false);
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.index(['item_id'], 'idx_mnu_item_images_item');
    });

  await knex.raw(`
    CREATE UNIQUE INDEX uq_mnu_item_images_primary
      ON ${APP_SCHEMA}.mnu_item_images (item_id) WHERE is_primary
  `);

  await knex.raw(`
    INSERT INTO ${APP_SCHEMA}.mnu_item_images
      (item_id, image_path, image_mime, sort_order, is_primary, created_by)
    SELECT id, image_path, COALESCE(image_mime, 'image/jpeg'), 0, true, updated_by
      FROM ${APP_SCHEMA}.mnu_items
     WHERE image_path IS NOT NULL
  `);

  /* ---------------- 2.7 category schedule ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_category_availability', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('category_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_categories`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      t.smallint('day_of_week').notNullable();
      t.time('start_time').notNullable();
      t.time('end_time').notNullable();
      t.boolean('crosses_midnight').notNullable().defaultTo(false);
      t.index(['category_id'], 'idx_mnu_category_availability_category');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_category_availability
    ADD CONSTRAINT chk_mnu_category_availability_day CHECK (day_of_week BETWEEN 0 AND 6),
    ADD CONSTRAINT chk_mnu_category_availability_window CHECK (crosses_midnight = true OR end_time > start_time)
  `);

  /* ---------------- 3.2 branch copy source version ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('rcp_recipes', (t) => {
    t.uuid('source_version_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.rcp_recipe_versions`)
      .onDelete('SET NULL');
  });

  /*
   * Existing copies: the head-office version approved last before the
   * copy was made.
   */
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.rcp_recipes c
       SET source_version_id = (
         SELECT v.id
           FROM ${APP_SCHEMA}.rcp_recipe_versions v
          WHERE v.recipe_id = c.source_recipe_id
            AND v.approved_at IS NOT NULL
            AND v.approved_at <= c.created_at
          ORDER BY v.approved_at DESC
          LIMIT 1)
     WHERE c.source_recipe_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('rcp_recipes', (t) => {
    t.dropColumn('source_version_id');
  });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_category_availability');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_item_images');
}

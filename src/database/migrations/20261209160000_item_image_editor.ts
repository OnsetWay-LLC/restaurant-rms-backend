import type { Knex } from 'knex';

/*
 * E11 — item image editor: the original (kept in the private storage folder),
 * the edit steps (JSON), the size of the shown image and its WebP variants.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mnu_item_images
      ADD COLUMN IF NOT EXISTS original_path text,
      ADD COLUMN IF NOT EXISTS original_mime text,
      ADD COLUMN IF NOT EXISTS edit jsonb,
      ADD COLUMN IF NOT EXISTS width integer,
      ADD COLUMN IF NOT EXISTS height integer,
      ADD COLUMN IF NOT EXISTS variants jsonb;

    ALTER TABLE app.mnu_items
      ADD COLUMN IF NOT EXISTS image_variants jsonb;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mnu_items DROP COLUMN IF EXISTS image_variants;
    ALTER TABLE app.mnu_item_images
      DROP COLUMN IF EXISTS variants,
      DROP COLUMN IF EXISTS height,
      DROP COLUMN IF EXISTS width,
      DROP COLUMN IF EXISTS edit,
      DROP COLUMN IF EXISTS original_mime,
      DROP COLUMN IF EXISTS original_path;
  `);
}

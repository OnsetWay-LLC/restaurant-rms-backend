import type { Knex } from 'knex';

/* E5: how a builder item is drawn on its card. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mnu_items
      ADD COLUMN IF NOT EXISTS builder_cover varchar(10) NULL;
    UPDATE app.mnu_items SET builder_cover = 'exploded'
      WHERE builder IS NOT NULL AND builder_cover IS NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.mnu_items DROP COLUMN IF EXISTS builder_cover;`,
  );
}

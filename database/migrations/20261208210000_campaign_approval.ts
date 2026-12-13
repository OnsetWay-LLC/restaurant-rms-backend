import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mkt_campaigns
      ADD COLUMN IF NOT EXISTS approved_by uuid,
      ADD COLUMN IF NOT EXISTS approved_at timestamptz;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mkt_campaigns
      DROP COLUMN IF EXISTS approved_by,
      DROP COLUMN IF EXISTS approved_at;
  `);
}

import type { Knex } from 'knex';

/* B23: who approved a campaign and when (schedule/launch need it). */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mkt_campaigns
      ADD COLUMN IF NOT EXISTS approved_by uuid NULL,
      ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.mkt_campaigns
      DROP COLUMN IF EXISTS approved_at,
      DROP COLUMN IF EXISTS approved_by;
  `);
}

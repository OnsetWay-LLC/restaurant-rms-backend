import type { Knex } from 'knex';

/*
 * Guided help: the in-app tours / checklists progress of ONE user (not per
 * branch). The texts live in the frontend; only the progress is stored.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.user_guides (
      user_id uuid PRIMARY KEY REFERENCES app.sec_users(id) ON DELETE CASCADE,
      seen_tours jsonb NOT NULL DEFAULT '{}'::jsonb,
      checklists jsonb NOT NULL DEFAULT '{}'::jsonb,
      auto_started_at timestamptz NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE IF EXISTS app.user_guides;');
}

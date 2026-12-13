import type { Knex } from 'knex';

/*
 * Dashboard preferences: per user (not per branch / role). Hidden boxes,
 * the order of the boxes and the pinned shortcuts.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.dashboard_preferences (
      user_id uuid PRIMARY KEY REFERENCES app.sec_users(id) ON DELETE CASCADE,
      hidden jsonb NOT NULL DEFAULT '[]'::jsonb,
      "order" jsonb NOT NULL DEFAULT '[]'::jsonb,
      pinned jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE IF EXISTS app.dashboard_preferences;');
}

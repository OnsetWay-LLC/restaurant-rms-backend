import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.mnu_price_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL,
      channel varchar(20),
      branch_id uuid,
      source varchar(10) NOT NULL,
      currency_code varchar(3),
      old_price numeric(18,4),
      new_price numeric(18,4),
      changed_by uuid,
      changed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS mnu_price_history_item_idx
      ON app.mnu_price_history (item_id, changed_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE IF EXISTS app.mnu_price_history');
}

import type { Knex } from 'knex';

/* D16: who accepted an online order at the POS and when. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.drc_orders
      ADD COLUMN IF NOT EXISTS accepted_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS accepted_by uuid NULL;
    UPDATE app.drc_orders SET accepted_at = updated_at
      WHERE pos_order_id IS NOT NULL AND accepted_at IS NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.drc_orders
      DROP COLUMN IF EXISTS accepted_by,
      DROP COLUMN IF EXISTS accepted_at;
  `);
}

import type { Knex } from 'knex';

/*
 * A7: price history. One row per change of an item / combo price:
 *  source 'channel' = channel price, 'branch' = branch x channel price,
 *  'base' = the base_price of the item or combo itself (channel is NULL).
 * item_id holds an item id or a combo id (entity_type says which), so it has
 * no foreign key.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS app.mnu_price_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(8) NOT NULL DEFAULT 'item',
      item_id uuid NOT NULL,
      channel varchar(20) NULL,
      branch_id uuid NULL,
      source varchar(8) NOT NULL,
      currency_code varchar(10) NULL,
      old_price numeric(18,4) NULL,
      new_price numeric(18,4) NULL,
      changed_by uuid NULL,
      changed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mnu_price_history_source CHECK (source IN ('channel', 'branch', 'base')),
      CONSTRAINT ck_mnu_price_history_entity CHECK (entity_type IN ('item', 'combo'))
    );
    CREATE INDEX IF NOT EXISTS ix_mnu_price_history_item
      ON app.mnu_price_history (item_id, changed_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS app.mnu_price_history;`);
}

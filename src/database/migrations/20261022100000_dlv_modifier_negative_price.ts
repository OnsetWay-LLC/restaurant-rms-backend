import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * A modifier option can lower the price (e.g. "small" = -0.25), so its
 * platform price may be negative; items and combos stay >= 0.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.dlv_price_list_items
    DROP CONSTRAINT chk_dlv_price_list_items_target,
    ADD CONSTRAINT chk_dlv_price_list_items_target CHECK (
      num_nonnulls(menu_item_id, modifier_option_id, combo_id) = 1
      AND (modifier_option_id IS NOT NULL OR price >= 0)
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.dlv_price_list_items SET price = 0 WHERE price < 0
  `);
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.dlv_price_list_items
    DROP CONSTRAINT chk_dlv_price_list_items_target,
    ADD CONSTRAINT chk_dlv_price_list_items_target CHECK (
      num_nonnulls(menu_item_id, modifier_option_id, combo_id) = 1 AND price >= 0
    )
  `);
}

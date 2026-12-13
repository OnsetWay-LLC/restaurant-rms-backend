import type { Knex } from 'knex';

const APP = 'app';

/*
 * E3/E4: the picks of a "build your order" line, stored as a snapshot (names and
 * prices of that moment) with what they add to the price of ONE unit.
 */
export async function up(knex: Knex): Promise<void> {
  for (const table of [
    'pos_order_lines',
    'qr_order_draft_items',
    'drc_cart_lines',
    'drc_order_lines',
  ]) {
    await knex.raw(`
      ALTER TABLE ${APP}.${table}
        ADD COLUMN IF NOT EXISTS builder jsonb NULL,
        ADD COLUMN IF NOT EXISTS builder_extra numeric(18,4) NOT NULL DEFAULT 0;
    `);
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'pos_order_lines',
    'qr_order_draft_items',
    'drc_cart_lines',
    'drc_order_lines',
  ]) {
    await knex.raw(`
      ALTER TABLE ${APP}.${table}
        DROP COLUMN IF EXISTS builder,
        DROP COLUMN IF EXISTS builder_extra;
    `);
  }
}

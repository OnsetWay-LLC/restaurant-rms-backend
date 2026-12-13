import type { Knex } from 'knex';

const APP = 'app';

/*
 * E8: meals (combo v2) on the QR draft and on the store cart / order.
 * - QR draft item: ONE row per meal (item_id = first component, kept for the FK).
 * - store cart line: same; the order explodes it into component lines tied by combo_line_id.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.qr_order_draft_items
      ADD COLUMN IF NOT EXISTS combo_id uuid NULL REFERENCES ${APP}.mnu_combos(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS combo_selection jsonb NULL,
      ADD COLUMN IF NOT EXISTS combo_snapshot jsonb NULL;

    ALTER TABLE ${APP}.drc_cart_lines
      ADD COLUMN IF NOT EXISTS combo_id uuid NULL REFERENCES ${APP}.mnu_combos(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS combo_selection jsonb NULL;

    ALTER TABLE ${APP}.drc_order_lines
      ADD COLUMN IF NOT EXISTS combo_line_id uuid NULL,
      ADD COLUMN IF NOT EXISTS combo_selection jsonb NULL,
      ADD COLUMN IF NOT EXISTS combo_snapshot jsonb NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.drc_order_lines
      DROP COLUMN IF EXISTS combo_snapshot,
      DROP COLUMN IF EXISTS combo_selection,
      DROP COLUMN IF EXISTS combo_line_id;
    ALTER TABLE ${APP}.drc_cart_lines
      DROP COLUMN IF EXISTS combo_selection,
      DROP COLUMN IF EXISTS combo_id;
    ALTER TABLE ${APP}.qr_order_draft_items
      DROP COLUMN IF EXISTS combo_snapshot,
      DROP COLUMN IF EXISTS combo_selection,
      DROP COLUMN IF EXISTS combo_id;
  `);
}

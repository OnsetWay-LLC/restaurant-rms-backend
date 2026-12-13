import type { Knex } from 'knex';

const APP = 'app';

/*
 * E8: a meal (combo v2) on the POS order is stored as ONE group of ordinary
 * lines (one per component) so the kitchen, stock, voids and reports keep
 * working per item. combo_line_id ties the lines of one meal line together; the
 * FIRST line carries the whole price of the meal and a snapshot of it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_order_lines
      ADD COLUMN IF NOT EXISTS combo_id uuid NULL REFERENCES ${APP}.mnu_combos(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS combo_line_id uuid NULL,
      ADD COLUMN IF NOT EXISTS combo_snapshot jsonb NULL;

    CREATE INDEX IF NOT EXISTS ix_pos_order_lines_combo_line
      ON ${APP}.pos_order_lines (combo_line_id) WHERE combo_line_id IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.ix_pos_order_lines_combo_line;
    ALTER TABLE ${APP}.pos_order_lines
      DROP COLUMN IF EXISTS combo_snapshot,
      DROP COLUMN IF EXISTS combo_line_id,
      DROP COLUMN IF EXISTS combo_id;
  `);
}

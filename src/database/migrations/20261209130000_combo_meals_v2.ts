import type { Knex } from 'knex';

const APP = 'app';

/*
 * E6: meals v2.
 * - slot: mode (fixed | swap | extra | null = the old min/max rule), the
 *   included choices with their quantity, max_extra (extra mode only).
 * - choice (slot item): choice_id (the same item may appear more than once in a
 *   slot), preset modifiers (price already inside price_delta), extra_price.
 * Old combos are NOT touched: mode stays NULL.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.mnu_combo_slots
      ADD COLUMN IF NOT EXISTS mode varchar(10) NULL,
      ADD COLUMN IF NOT EXISTS included jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS max_extra smallint NOT NULL DEFAULT 0;

    ALTER TABLE ${APP}.mnu_combo_slots
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slots_mode,
      ADD CONSTRAINT chk_mnu_combo_slots_mode
        CHECK (mode IS NULL OR mode IN ('fixed', 'swap', 'extra')),
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slots_max_extra,
      ADD CONSTRAINT chk_mnu_combo_slots_max_extra
        CHECK (max_extra >= 0 AND max_extra <= 20);

    ALTER TABLE ${APP}.mnu_combo_slot_items
      ADD COLUMN IF NOT EXISTS choice_id varchar(60) NULL,
      ADD COLUMN IF NOT EXISTS preset_modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS extra_price numeric(18,4) NULL;

    UPDATE ${APP}.mnu_combo_slot_items SET choice_id = item_id::text WHERE choice_id IS NULL;

    ALTER TABLE ${APP}.mnu_combo_slot_items ALTER COLUMN choice_id SET NOT NULL;

    ALTER TABLE ${APP}.mnu_combo_slot_items
      DROP CONSTRAINT IF EXISTS uq_mnu_combo_slot_items;
    DROP INDEX IF EXISTS ${APP}.uq_mnu_combo_slot_items;

    ALTER TABLE ${APP}.mnu_combo_slot_items
      ADD CONSTRAINT uq_mnu_combo_slot_choices UNIQUE (combo_slot_id, choice_id);

    ALTER TABLE ${APP}.mnu_combo_slot_items
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slot_items_extra_price,
      ADD CONSTRAINT chk_mnu_combo_slot_items_extra_price
        CHECK (extra_price IS NULL OR extra_price >= 0);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.mnu_combo_slot_items
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slot_items_extra_price,
      DROP CONSTRAINT IF EXISTS uq_mnu_combo_slot_choices;
    DELETE FROM ${APP}.mnu_combo_slot_items a USING ${APP}.mnu_combo_slot_items b
      WHERE a.combo_slot_id = b.combo_slot_id AND a.item_id = b.item_id AND a.id > b.id;
    ALTER TABLE ${APP}.mnu_combo_slot_items
      ADD CONSTRAINT uq_mnu_combo_slot_items UNIQUE (combo_slot_id, item_id),
      DROP COLUMN IF EXISTS choice_id,
      DROP COLUMN IF EXISTS preset_modifiers,
      DROP COLUMN IF EXISTS extra_price;
    ALTER TABLE ${APP}.mnu_combo_slots
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slots_mode,
      DROP CONSTRAINT IF EXISTS chk_mnu_combo_slots_max_extra,
      DROP COLUMN IF EXISTS mode,
      DROP COLUMN IF EXISTS included,
      DROP COLUMN IF EXISTS max_extra;
  `);
}

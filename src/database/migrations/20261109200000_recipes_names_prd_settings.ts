import type { Knex } from 'knex';

const S = 'app';

/*
 * Q2_RECIPES_PRD (2026-11-09).
 *  1. rcp_recipes.names (jsonb) - recipe name per menu language, same
 *     rules as mnu_items.names. rcp_recipes.name stays = first language.
 *  2. prd_settings.pick_strategy (fefo | fifo, NULL = fefo) and
 *     prd_settings.require_pick_pin (NULL = true), both per branch with
 *     fallback to the restaurant row.
 *  3. prd_tolerances: no upper limit (0 or more).
 *  4. prd_orders.pick_strategy: strategy snapshot taken at start.
 *  5. prd_pick_lines.pin_confirmed_at: the picked_by PIN confirmation
 *     (BR-PRD-12); prd_pin_attempts: wrong-PIN lock-out log.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.rcp_recipes
    ADD COLUMN IF NOT EXISTS names jsonb NOT NULL DEFAULT '{}'::jsonb
  `);
  await knex.raw(`
    UPDATE ${S}.rcp_recipes
       SET names = jsonb_build_object(
             coalesce((SELECT menu_languages[1] FROM ${S}.restaurant_profile LIMIT 1), 'ar'),
             name)
     WHERE names = '{}'::jsonb
  `);

  await knex.raw(`
    ALTER TABLE ${S}.prd_settings
    ADD COLUMN IF NOT EXISTS pick_strategy varchar(4) NULL,
    ADD COLUMN IF NOT EXISTS require_pick_pin boolean NULL
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_settings
    ADD CONSTRAINT chk_prd_settings_pick_strategy
      CHECK (pick_strategy IS NULL OR pick_strategy IN ('fefo','fifo'))
  `);

  await knex.raw(`
    ALTER TABLE ${S}.prd_tolerances DROP CONSTRAINT IF EXISTS chk_prd_tol_pct
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_tolerances
    ADD CONSTRAINT chk_prd_tol_pct CHECK (tolerance_pct >= 0)
  `);

  await knex.raw(`
    ALTER TABLE ${S}.prd_orders
    ADD COLUMN IF NOT EXISTS pick_strategy varchar(4) NULL
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_orders
    ADD CONSTRAINT chk_prd_orders_pick_strategy
      CHECK (pick_strategy IS NULL OR pick_strategy IN ('fefo','fifo'))
  `);

  await knex.raw(`
    ALTER TABLE ${S}.prd_pick_lines
    ADD COLUMN IF NOT EXISTS pin_confirmed_at timestamptz NULL
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${S}.prd_pin_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      order_id uuid NULL,
      success boolean NOT NULL,
      reason varchar(40) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_prd_pin_attempts_user
    ON ${S}.prd_pin_attempts (user_id, created_at DESC)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS ${S}.prd_pin_attempts`);
  await knex.raw(`
    ALTER TABLE ${S}.prd_pick_lines DROP COLUMN IF EXISTS pin_confirmed_at
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_orders
    DROP CONSTRAINT IF EXISTS chk_prd_orders_pick_strategy
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_orders DROP COLUMN IF EXISTS pick_strategy
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_tolerances DROP CONSTRAINT IF EXISTS chk_prd_tol_pct
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_tolerances
    ADD CONSTRAINT chk_prd_tol_pct
      CHECK (tolerance_pct >= 0 AND tolerance_pct <= 100)
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_settings
    DROP CONSTRAINT IF EXISTS chk_prd_settings_pick_strategy
  `);
  await knex.raw(`
    ALTER TABLE ${S}.prd_settings
    DROP COLUMN IF EXISTS require_pick_pin,
    DROP COLUMN IF EXISTS pick_strategy
  `);
  await knex.raw(`ALTER TABLE ${S}.rcp_recipes DROP COLUMN IF EXISTS names`);
}

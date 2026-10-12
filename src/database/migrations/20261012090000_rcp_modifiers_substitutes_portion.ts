import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-3.
 * 1) Modifier option ingredients (decision 2026-10-11: "extra cheese"
 *    takes stock too). 'add' = extra stock used, 'remove' = less stock
 *    ("no onion"). Edited directly like the menu.
 * 2) Substitutes (FR-RCP-013) per recipe and original item, so they
 *    survive new versions. A substitute dearer than the original by more
 *    than the kitchen setting needs approval.
 * 3) Portion control (FR-RCP-011) on the version: a change goes through
 *    a new version and approval.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_modifier_option_ingredients', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('modifier_option_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_options`)
        .onDelete('CASCADE');
      table
        .uuid('inventory_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      table.string('direction', 10).notNullable().defaultTo('add');
      table.decimal('net_qty', 18, 6).notNullable();
      table
        .uuid('uom_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.uom_units`)
        .onDelete('RESTRICT');
      table.decimal('shrinkage_pct', 5, 2).notNullable().defaultTo(0);
      table.decimal('base_qty', 18, 6).notNullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['modifier_option_id', 'inventory_item_id', 'direction'], {
        indexName: 'uq_rcp_mod_ingredients',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_modifier_option_ingredients
    ADD CONSTRAINT chk_rcp_mod_ingredients_direction CHECK (direction IN ('add', 'remove')),
    ADD CONSTRAINT chk_rcp_mod_ingredients_qty CHECK (net_qty > 0 AND base_qty > 0),
    ADD CONSTRAINT chk_rcp_mod_ingredients_shrinkage CHECK (shrinkage_pct >= 0 AND shrinkage_pct < 100);
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_recipe_substitutes', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('recipe_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipes`)
        .onDelete('CASCADE');
      table
        .uuid('original_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      table
        .uuid('substitute_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      /* base units of the substitute for one base unit of the original */
      table.decimal('conversion_ratio', 18, 6).notNullable().defaultTo(1);
      table.string('status', 20).notNullable();
      table.string('notes', 300).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('approved_by').nullable();
      table.timestamp('approved_at', { useTz: true }).nullable();
      table.unique(['recipe_id', 'original_item_id', 'substitute_item_id'], {
        indexName: 'uq_rcp_substitutes',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_substitutes
    ADD CONSTRAINT chk_rcp_substitutes_status CHECK (status IN ('approved', 'pending_approval')),
    ADD CONSTRAINT chk_rcp_substitutes_ratio CHECK (conversion_ratio > 0),
    ADD CONSTRAINT chk_rcp_substitutes_self CHECK (original_item_id <> substitute_item_id);

    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_versions
    ADD COLUMN portion_size numeric(18,4) NULL,
    ADD COLUMN portion_uom_id uuid NULL REFERENCES ${APP_SCHEMA}.uom_units(id) ON DELETE RESTRICT,
    ADD COLUMN portion_tolerance_pct numeric(5,2) NOT NULL DEFAULT 5,
    ADD CONSTRAINT chk_rcp_versions_portion CHECK (
      (portion_size IS NULL AND portion_uom_id IS NULL) OR (portion_size > 0 AND portion_uom_id IS NOT NULL)
    ),
    ADD CONSTRAINT chk_rcp_versions_tolerance CHECK (portion_tolerance_pct BETWEEN 0 AND 50);

    /* the guard now covers the portion fields too */
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.rcp_guard_version() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'draft' THEN
          RAISE EXCEPTION 'RCP_VERSION_IMMUTABLE' USING ERRCODE = 'P0001';
        END IF;
        RETURN OLD;
      END IF;

      IF OLD.status IN ('approved', 'superseded', 'pending_approval') AND (
           NEW.yield_qty IS DISTINCT FROM OLD.yield_qty
        OR NEW.yield_uom_id IS DISTINCT FROM OLD.yield_uom_id
        OR NEW.expected_yield_pct IS DISTINCT FROM OLD.expected_yield_pct
        OR NEW.total_input_qty IS DISTINCT FROM OLD.total_input_qty
        OR NEW.total_output_qty IS DISTINCT FROM OLD.total_output_qty
        OR NEW.portion_size IS DISTINCT FROM OLD.portion_size
        OR NEW.portion_uom_id IS DISTINCT FROM OLD.portion_uom_id
        OR NEW.portion_tolerance_pct IS DISTINCT FROM OLD.portion_tolerance_pct
        OR NEW.version_no IS DISTINCT FROM OLD.version_no
        OR NEW.recipe_id IS DISTINCT FROM OLD.recipe_id
      ) THEN
        RAISE EXCEPTION 'RCP_VERSION_IMMUTABLE' USING ERRCODE = 'P0001';
      END IF;

      IF OLD.status = 'superseded' AND NEW.status <> 'superseded' THEN
        RAISE EXCEPTION 'RCP_VERSION_IMMUTABLE' USING ERRCODE = 'P0001';
      END IF;

      IF OLD.status = 'approved' AND NEW.status NOT IN ('approved', 'superseded') THEN
        RAISE EXCEPTION 'RCP_VERSION_IMMUTABLE' USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_versions
    DROP CONSTRAINT IF EXISTS chk_rcp_versions_tolerance,
    DROP CONSTRAINT IF EXISTS chk_rcp_versions_portion,
    DROP COLUMN IF EXISTS portion_tolerance_pct,
    DROP COLUMN IF EXISTS portion_uom_id,
    DROP COLUMN IF EXISTS portion_size;
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_recipe_substitutes');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_modifier_option_ingredients');
}

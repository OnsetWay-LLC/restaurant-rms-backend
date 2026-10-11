import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-1a — recipes, versions and ingredients
 * (FR-RCP-001 … 005, 013 optional ingredients).
 *
 * Project decisions (2026-10-11):
 * - recipe_type 'menu' = recipe of a menu item; 'prep' = prepared
 *   product (sauce, dough) made in batches: its output is an inventory
 *   item (output_item_id). Using a prep product in another recipe is
 *   just using that inventory item — this is the sub-recipe link
 *   (max 5 levels, no cycles; checked in the service).
 * - every change makes a new version; approved versions never change
 *   (BR-RCP-06, enforced by triggers below).
 * - one name (no name_ar / name_en).
 * - branch_id: NULL = all branches (branch copies come in B-1b).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_recipes', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('recipe_type', 10).notNullable();
      table.string('name', 150).notNullable();
      table
        .uuid('menu_item_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('RESTRICT');
      table
        .uuid('output_item_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      table
        .uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table.string('status', 20).notNullable().defaultTo('draft');
      table.uuid('current_version_id').nullable();
      table.timestamp('archived_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipes
    ADD CONSTRAINT chk_rcp_recipes_type CHECK (recipe_type IN ('menu', 'prep')),
    ADD CONSTRAINT chk_rcp_recipes_status CHECK (status IN ('draft', 'active', 'archived')),
    ADD CONSTRAINT chk_rcp_recipes_target CHECK (
      (recipe_type = 'menu' AND menu_item_id IS NOT NULL AND output_item_id IS NULL) OR
      (recipe_type = 'prep' AND output_item_id IS NOT NULL AND menu_item_id IS NULL)
    );

    CREATE UNIQUE INDEX uq_rcp_recipes_menu_item ON ${APP_SCHEMA}.rcp_recipes
      (menu_item_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
      WHERE menu_item_id IS NOT NULL AND status <> 'archived';

    CREATE UNIQUE INDEX uq_rcp_recipes_output_item ON ${APP_SCHEMA}.rcp_recipes
      (output_item_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
      WHERE output_item_id IS NOT NULL AND status <> 'archived';
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_recipe_versions', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('recipe_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipes`)
        .onDelete('CASCADE');
      table.integer('version_no').notNullable();
      table.string('status', 20).notNullable().defaultTo('draft');
      table.decimal('yield_qty', 18, 4).notNullable();
      table
        .uuid('yield_uom_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.uom_units`)
        .onDelete('RESTRICT');
      table.decimal('expected_yield_pct', 7, 2).nullable();
      table.decimal('total_input_qty', 18, 4).nullable();
      table.decimal('total_output_qty', 18, 4).nullable();
      table.text('notes').nullable();
      table.text('rejection_reason').nullable();
      table.uuid('submitted_by').nullable();
      table.timestamp('submitted_at', { useTz: true }).nullable();
      table.uuid('approved_by').nullable();
      table.timestamp('approved_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.unique(['recipe_id', 'version_no'], {
        indexName: 'uq_rcp_recipe_versions_no',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_versions
    ADD COLUMN actual_yield_pct numeric(9,2) GENERATED ALWAYS AS (
      CASE WHEN total_input_qty > 0 AND total_output_qty IS NOT NULL
           THEN round(total_output_qty / total_input_qty * 100, 2) END
    ) STORED,
    ADD CONSTRAINT chk_rcp_versions_status
      CHECK (status IN ('draft', 'pending_approval', 'approved', 'superseded')),
    ADD CONSTRAINT chk_rcp_versions_yield CHECK (yield_qty > 0),
    ADD CONSTRAINT chk_rcp_versions_expected CHECK (expected_yield_pct IS NULL OR expected_yield_pct > 0),
    ADD CONSTRAINT chk_rcp_versions_io CHECK (
      (total_input_qty IS NULL AND total_output_qty IS NULL) OR
      (total_input_qty > 0 AND total_output_qty > 0)
    );

    CREATE UNIQUE INDEX uq_rcp_versions_open ON ${APP_SCHEMA}.rcp_recipe_versions (recipe_id)
      WHERE status IN ('draft', 'pending_approval');

    ALTER TABLE ${APP_SCHEMA}.rcp_recipes
    ADD CONSTRAINT fk_rcp_recipes_current_version
      FOREIGN KEY (current_version_id) REFERENCES ${APP_SCHEMA}.rcp_recipe_versions(id) ON DELETE RESTRICT;
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_recipe_ingredients', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('version_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.rcp_recipe_versions`)
        .onDelete('CASCADE');
      table
        .uuid('inventory_item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.inv_items`)
        .onDelete('RESTRICT');
      table.decimal('net_qty', 18, 6).notNullable();
      table
        .uuid('uom_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.uom_units`)
        .onDelete('RESTRICT');
      table.decimal('shrinkage_pct', 5, 2).notNullable().defaultTo(0);
      /* gross quantity in the item base unit (what leaves the stock). */
      table.decimal('base_qty', 18, 6).notNullable();
      table.boolean('is_optional').notNullable().defaultTo(false);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.string('notes', 300).nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['version_id'], 'idx_rcp_ingredients_version');
      table.index(['inventory_item_id'], 'idx_rcp_ingredients_item');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_ingredients
    ADD COLUMN gross_qty numeric(18,6) GENERATED ALWAYS AS (
      round(net_qty / (1 - shrinkage_pct / 100), 6)
    ) STORED,
    ADD CONSTRAINT chk_rcp_ingredients_qty CHECK (net_qty > 0 AND base_qty > 0),
    ADD CONSTRAINT chk_rcp_ingredients_shrinkage CHECK (shrinkage_pct >= 0 AND shrinkage_pct < 100);

    /*
     * BR-RCP-06: an approved / superseded version never changes; the
     * only allowed update is approved -> superseded. Pending versions
     * are frozen too (only their status / review fields move).
     */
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

    CREATE TRIGGER trg_rcp_guard_version
      BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.rcp_recipe_versions
      FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.rcp_guard_version();

    /*
     * Ingredients change only while their version is a draft.
     */
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.rcp_guard_ingredient() RETURNS trigger AS $$
    DECLARE
      v_status text;
    BEGIN
      SELECT status INTO v_status FROM ${APP_SCHEMA}.rcp_recipe_versions
        WHERE id = (CASE WHEN TG_OP = 'DELETE' THEN OLD.version_id ELSE NEW.version_id END);

      IF v_status IS NOT NULL AND v_status <> 'draft' THEN
        RAISE EXCEPTION 'RCP_VERSION_IMMUTABLE' USING ERRCODE = 'P0001';
      END IF;

      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_rcp_guard_ingredient
      BEFORE INSERT OR UPDATE OR DELETE ON ${APP_SCHEMA}.rcp_recipe_ingredients
      FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.rcp_guard_ingredient();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_rcp_guard_ingredient ON ${APP_SCHEMA}.rcp_recipe_ingredients;
    DROP TRIGGER IF EXISTS trg_rcp_guard_version ON ${APP_SCHEMA}.rcp_recipe_versions;
    DROP FUNCTION IF EXISTS ${APP_SCHEMA}.rcp_guard_ingredient();
    DROP FUNCTION IF EXISTS ${APP_SCHEMA}.rcp_guard_version();
    ALTER TABLE IF EXISTS ${APP_SCHEMA}.rcp_recipes DROP CONSTRAINT IF EXISTS fk_rcp_recipes_current_version;
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_recipe_ingredients');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('rcp_recipe_versions');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('rcp_recipes');
}

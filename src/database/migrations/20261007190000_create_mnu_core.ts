import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * MNU part A-1 — categories, items, barcodes, modifier groups.
 * Project decisions (2026-10-07):
 * - one `name` (no name_ar / name_en — CLAUDE.md);
 * - menu edits are live (no draft / publish versions);
 * - no tenant_id (one database per restaurant).
 * branch_id NULL = the whole restaurant; a value = that branch only.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_categories', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('parent_category_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_categories`)
        .onDelete('RESTRICT');
      table.string('name', 120).notNullable();
      table.smallint('level').notNullable();
      table.integer('sort_order').notNullable().defaultTo(0);
      table.string('status', 20).notNullable().defaultTo('active');
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(
        ['parent_category_id', 'sort_order'],
        'idx_mnu_categories_parent',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_categories
    ADD CONSTRAINT chk_mnu_categories_level CHECK (level BETWEEN 1 AND 3),
    ADD CONSTRAINT chk_mnu_categories_status CHECK (status IN ('active', 'inactive'))
  `);

  await knex.schema.withSchema(APP_SCHEMA).createTable('mnu_items', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table
      .uuid('branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');
    table
      .uuid('category_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.mnu_categories`)
      .onDelete('RESTRICT');
    table.string('name', 150).notNullable();
    table.string('description', 500).nullable();
    table.string('sku', 60).nullable();
    table.decimal('base_price', 18, 4).notNullable().defaultTo(0);
    table.boolean('is_open_price').notNullable().defaultTo(false);
    table.decimal('min_amount', 18, 4).nullable();
    table.decimal('max_amount', 18, 4).nullable();
    table.string('default_tax_group_code', 40).nullable();
    table.string('status', 20).notNullable().defaultTo('draft');
    table.integer('sort_order').notNullable().defaultTo(0);
    table.boolean('is_featured').notNullable().defaultTo(false);
    table.string('badge_label', 40).nullable();
    table.string('image_path', 300).nullable();
    table.string('image_mime', 50).nullable();
    table.timestamp('archived_at', { useTz: true }).nullable();
    table.uuid('created_by').nullable();
    table.uuid('updated_by').nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).nullable();
    table.index(['category_id', 'sort_order'], 'idx_mnu_items_category');
    table.index(['status'], 'idx_mnu_items_status');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_items
    ADD CONSTRAINT chk_mnu_items_status CHECK (status IN ('draft', 'active', 'inactive', 'archived')),
    ADD CONSTRAINT chk_mnu_items_price CHECK (is_open_price = true OR base_price > 0),
    ADD CONSTRAINT chk_mnu_items_open_price CHECK (
      is_open_price = false OR (
        min_amount IS NOT NULL AND max_amount IS NOT NULL
        AND min_amount > 0 AND min_amount <= max_amount
      )
    )
  `);

  /*
   * BR-MNU-15 — SKU unique (when given).
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_mnu_items_sku ON ${APP_SCHEMA}.mnu_items (lower(sku)) WHERE sku IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_barcodes', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table.string('barcode', 60).notNullable().unique();
      table.string('barcode_type', 20).notNullable().defaultTo('ean13');
      table.boolean('is_primary').notNullable().defaultTo(false);
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['item_id'], 'idx_mnu_item_barcodes_item');
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_modifier_groups', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('name', 120).notNullable();
      table.smallint('min_select').notNullable().defaultTo(0);
      table.smallint('max_select').notNullable().defaultTo(1);
      table.boolean('is_required').notNullable().defaultTo(false);
      table.string('status', 20).notNullable().defaultTo('active');
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_modifier_groups
    ADD CONSTRAINT chk_mnu_modifier_groups_range CHECK (min_select >= 0 AND max_select >= 1 AND min_select <= max_select),
    ADD CONSTRAINT chk_mnu_modifier_groups_required CHECK (is_required = false OR min_select >= 1),
    ADD CONSTRAINT chk_mnu_modifier_groups_status CHECK (status IN ('active', 'inactive'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_modifier_options', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('modifier_group_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_groups`)
        .onDelete('CASCADE');
      table.string('name', 120).notNullable();
      table.decimal('price_delta', 18, 4).notNullable().defaultTo(0);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.string('status', 20).notNullable().defaultTo('active');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(
        ['modifier_group_id', 'sort_order'],
        'idx_mnu_modifier_options_group',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_modifier_options
    ADD CONSTRAINT chk_mnu_modifier_options_status CHECK (status IN ('active', 'inactive'))
  `);

  /*
   * FR-MNU-004 / BR-MNU-06 — an option switched off in one branch only.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_modifier_option_branch_overrides', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('modifier_option_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_options`)
        .onDelete('CASCADE');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      table.string('reason', 300).nullable();
      table.timestamp('expires_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['modifier_option_id', 'branch_id'], {
        indexName: 'uq_mnu_option_branch_overrides',
      });
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_modifier_groups', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table
        .uuid('modifier_group_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_groups`)
        .onDelete('RESTRICT');
      table.integer('display_order').notNullable().defaultTo(0);
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['item_id', 'modifier_group_id'], {
        indexName: 'uq_mnu_item_modifier_groups',
      });
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_modifier_groups');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_modifier_option_branch_overrides');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_modifier_options');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_modifier_groups');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_barcodes');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_items');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_categories');
}

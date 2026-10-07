import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * MNU part A-3 — combos / meals with choice slots (FR-MNU-005).
 * Final price = base price + the price_delta of each chosen item
 * (BR-MNU-07).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combos', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('category_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_categories`)
        .onDelete('RESTRICT');
      table.string('name', 150).notNullable();
      table.string('description', 500).nullable();
      table.decimal('base_price', 18, 4).notNullable();
      table.string('default_tax_group_code', 40).nullable();
      table.string('status', 20).notNullable().defaultTo('draft');
      table.integer('sort_order').notNullable().defaultTo(0);
      table.boolean('is_featured').notNullable().defaultTo(false);
      table.string('badge_label', 40).nullable();
      table.timestamp('archived_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(['status'], 'idx_mnu_combos_status');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_combos
    ADD CONSTRAINT chk_mnu_combos_price CHECK (base_price > 0),
    ADD CONSTRAINT chk_mnu_combos_status CHECK (status IN ('draft', 'active', 'inactive', 'archived'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_slots', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      table.string('name', 120).notNullable();
      table.smallint('min_select').notNullable().defaultTo(1);
      table.smallint('max_select').notNullable().defaultTo(1);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.index(['combo_id', 'sort_order'], 'idx_mnu_combo_slots_combo');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_combo_slots
    ADD CONSTRAINT chk_mnu_combo_slots_range CHECK (min_select >= 0 AND max_select >= 1 AND min_select <= max_select)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_slot_items', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('combo_slot_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combo_slots`)
        .onDelete('CASCADE');
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('RESTRICT');
      table.decimal('price_delta', 18, 4).notNullable().defaultTo(0);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.unique(['combo_slot_id', 'item_id'], {
        indexName: 'uq_mnu_combo_slot_items',
      });
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_combo_slot_items');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_combo_slots');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_combos');
}

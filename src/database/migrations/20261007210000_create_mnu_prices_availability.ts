import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

const CHANNELS = `('dine_in', 'takeaway', 'delivery', 'drive_thru', 'kiosk', 'qr_order')`;

/*
 * MNU part A-2 — channel prices, branch price overrides, availability
 * schedule, 86'd records and tax group per channel
 * (FR-MNU-006 / 007 / 008 / 009 / 015).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_channel_prices', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table.string('channel', 20).notNullable();
      table.decimal('price', 18, 4).notNullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.unique(['item_id', 'channel'], {
        indexName: 'uq_mnu_item_channel_prices',
      });
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_branch_prices', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      table.string('channel', 20).notNullable();
      table.decimal('price', 18, 4).notNullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.unique(['item_id', 'branch_id', 'channel'], {
        indexName: 'uq_mnu_item_branch_prices',
      });
      table.index(['branch_id'], 'idx_mnu_item_branch_prices_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_item_channel_prices
    ADD CONSTRAINT chk_mnu_channel_prices_channel CHECK (channel IN ${CHANNELS}),
    ADD CONSTRAINT chk_mnu_channel_prices_price CHECK (price > 0);
    ALTER TABLE ${APP_SCHEMA}.mnu_item_branch_prices
    ADD CONSTRAINT chk_mnu_branch_prices_channel CHECK (channel IN ${CHANNELS}),
    ADD CONSTRAINT chk_mnu_branch_prices_price CHECK (price > 0);
  `);

  /*
   * day_of_week: 0 = Sunday … 6 = Saturday (branch local time).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_availability', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table.smallint('day_of_week').notNullable();
      table.time('start_time').notNullable();
      table.time('end_time').notNullable();
      table.boolean('crosses_midnight').notNullable().defaultTo(false);
      table.index(['item_id', 'day_of_week'], 'idx_mnu_item_availability_item');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_item_availability
    ADD CONSTRAINT chk_mnu_availability_day CHECK (day_of_week BETWEEN 0 AND 6),
    ADD CONSTRAINT chk_mnu_availability_window CHECK (crosses_midnight = true OR end_time > start_time)
  `);

  /*
   * FR-MNU-009 / BR-MNU-12 / 13 — 86'd per item × branch, with history.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_suspensions', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      table.string('reason', 200).nullable();
      table
        .timestamp('started_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('started_by').notNullable();
      table.timestamp('auto_reset_at', { useTz: true }).nullable();
      table.timestamp('ended_at', { useTz: true }).nullable();
      table.uuid('ended_by').nullable();
      table.string('end_reason', 20).nullable();
      table.index(['branch_id', 'item_id'], 'idx_mnu_item_suspensions_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_item_suspensions
    ADD CONSTRAINT chk_mnu_suspensions_end_reason CHECK (end_reason IS NULL OR end_reason IN ('manual', 'auto'));
    CREATE UNIQUE INDEX uq_mnu_item_suspensions_open
    ON ${APP_SCHEMA}.mnu_item_suspensions (item_id, branch_id) WHERE ended_at IS NULL;
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_item_tax_groups', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('item_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table.string('channel', 20).notNullable();
      table.string('tax_group_code', 40).notNullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['item_id', 'channel'], {
        indexName: 'uq_mnu_item_tax_groups',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_item_tax_groups
    ADD CONSTRAINT chk_mnu_tax_groups_channel CHECK (channel IN ${CHANNELS})
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_tax_groups');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_suspensions');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_availability');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_branch_prices');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('mnu_item_channel_prices');
}

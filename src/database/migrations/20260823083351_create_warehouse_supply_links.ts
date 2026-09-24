import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'warehouse_supply_links';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('source_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');

    table
      .uuid('target_warehouse_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.warehouses`)
      .onDelete('RESTRICT');

    table.integer('priority').notNullable().defaultTo(1);

    table.boolean('is_active').notNullable().defaultTo(true);

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ['source_warehouse_id', 'target_warehouse_id'],
      'uq_warehouse_supply_source_target',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouse_supply_not_self
    CHECK (
      source_warehouse_id <> target_warehouse_id
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouse_supply_priority
    CHECK (
      priority > 0
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_warehouse_supply_source
    ON ${APP_SCHEMA}.${TABLE_NAME} (source_warehouse_id)
  `);

  await knex.raw(`
    CREATE INDEX idx_warehouse_supply_target
    ON ${APP_SCHEMA}.${TABLE_NAME} (target_warehouse_id)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

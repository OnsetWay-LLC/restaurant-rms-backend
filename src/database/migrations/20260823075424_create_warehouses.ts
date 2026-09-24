import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'warehouses';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('restaurant_profile_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.restaurant_profile`)
      .onDelete('RESTRICT');

    table
      .uuid('branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    table.string('code', 30).notNullable();

    table.string('name', 150).notNullable();

    table.string('warehouse_type', 20).notNullable();

    table
      .string('costing_method', 20)
      .notNullable()
      .defaultTo('weighted_average');

    table.string('status', 20).notNullable().defaultTo('active');

    table.boolean('is_active').notNullable().defaultTo(true);

    table.timestamp('frozen_at', { useTz: true }).nullable();

    table.text('frozen_reason').nullable();

    table.uuid('frozen_by').nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ['restaurant_profile_id', 'code'],
      'uq_warehouses_restaurant_code',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouses_type
    CHECK (
      warehouse_type IN ('parent', 'child')
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouses_status
    CHECK (
      status IN ('active', 'frozen')
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouses_costing_method
    CHECK (
      costing_method IN (
        'fifo',
        'weighted_average'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouses_branch_assignment
    CHECK (
      (
        warehouse_type = 'parent'
        AND branch_id IS NULL
      )
      OR
      (
        warehouse_type = 'child'
        AND branch_id IS NOT NULL
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_warehouses_frozen_data
    CHECK (
      status <> 'frozen'
      OR frozen_at IS NOT NULL
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_warehouses_branch
    ON ${APP_SCHEMA}.${TABLE_NAME} (branch_id)
  `);

  await knex.raw(`
    CREATE INDEX idx_warehouses_type
    ON ${APP_SCHEMA}.${TABLE_NAME} (warehouse_type)
  `);

  await knex.raw(`
    CREATE INDEX idx_warehouses_status
    ON ${APP_SCHEMA}.${TABLE_NAME} (status)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

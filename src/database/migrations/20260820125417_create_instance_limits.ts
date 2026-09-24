import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'instance_limits';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('restaurant_profile_id')
      .notNullable()
      .unique()
      .references('id')
      .inTable(`${APP_SCHEMA}.restaurant_profile`)
      .onDelete('RESTRICT');

    table.integer('users_limit').notNullable();

    table.integer('branches_limit').notNullable();

    table.integer('warehouses_limit').notNullable();

    table
      .timestamp('last_synced_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_instance_limits_users
    CHECK (users_limit > 0)
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_instance_limits_branches
    CHECK (branches_limit > 0)
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_instance_limits_warehouses
    CHECK (warehouses_limit > 0)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'instance_subscription';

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

    table.string('activation_instance_id', 100).notNullable().unique();

    table.string('activation_subscription_id', 100).notNullable().unique();

    table.string('plan_code', 100).notNullable();

    table.string('status', 30).notNullable();

    table.string('billing_cycle', 30).nullable();

    table.decimal('price_amount', 18, 4).notNullable();

    table.string('currency_code', 3).notNullable();

    table.timestamp('starts_at', { useTz: true }).notNullable();

    table.timestamp('ends_at', { useTz: true }).notNullable();

    table.timestamp('grace_ends_at', { useTz: true }).nullable();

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
    ADD CONSTRAINT chk_instance_subscription_period
    CHECK (ends_at > starts_at)
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_instance_subscription_grace_period
    CHECK (
      grace_ends_at IS NULL
      OR grace_ends_at >= ends_at
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

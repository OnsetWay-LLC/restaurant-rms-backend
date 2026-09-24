import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_permissions';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.string('code', 150).notNullable().unique();

    table.string('name', 150).notNullable();

    table.string('owner_module', 20).notNullable();

    table.text('description').nullable();

    table.boolean('is_active').notNullable().defaultTo(true);

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(['owner_module'], 'idx_sec_permissions_owner_module');

    table.index(['is_active'], 'idx_sec_permissions_active');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

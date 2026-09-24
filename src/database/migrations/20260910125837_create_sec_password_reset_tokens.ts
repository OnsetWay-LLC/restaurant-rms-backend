import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('sec_password_reset_tokens', (table) => {
      table.uuid('id').primary();

      table
        .uuid('user_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.sec_users`)
        .onDelete('CASCADE');

      table.string('token_hash', 64).notNullable().unique();

      table
        .timestamp('expires_at', {
          useTz: true,
        })
        .notNullable();

      table
        .timestamp('used_at', {
          useTz: true,
        })
        .nullable();

      table
        .timestamp('created_at', {
          useTz: true,
        })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(
        ['user_id', 'created_at'],
        'idx_sec_password_reset_user_created',
      );

      table.index(['expires_at'], 'idx_sec_password_reset_expires');
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('sec_password_reset_tokens');
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('sec_mfa_challenges', (table) => {
      table.uuid('id').primary();

      table
        .uuid('user_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.sec_users`)
        .onDelete('CASCADE');

      table.string('channel', 20).notNullable().defaultTo('email');

      table.string('code_hash', 128).notNullable();

      table.timestamp('expires_at', { useTz: true }).notNullable();

      table.timestamp('used_at', { useTz: true }).nullable();

      table.integer('attempt_count').notNullable().defaultTo(0);

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(
        ['user_id', 'created_at'],
        'idx_sec_mfa_challenges_user_created',
      );

      table.index(['expires_at'], 'idx_sec_mfa_challenges_expires_at');
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('sec_mfa_challenges');
}

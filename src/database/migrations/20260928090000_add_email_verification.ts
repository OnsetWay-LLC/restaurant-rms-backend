import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Mandatory email verification for users created by the OWNER.
 * (Project decision — not part of FR-SEC-001.)
 *
 * - sec_users.email_verified_at: NULL = not verified → login is refused.
 * - sec_email_verification_tokens: one-time, hashed, expiring tokens
 *   (same design as sec_password_reset_tokens).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('sec_users', (table) => {
    table.timestamp('email_verified_at', { useTz: true }).nullable();
  });

  /*
   * Existing users are treated as verified so nobody is locked out
   * by this migration.
   */
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.sec_users
    SET email_verified_at = now()
    WHERE email IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('sec_email_verification_tokens', (table) => {
      table.uuid('id').primary();

      table
        .uuid('user_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.sec_users`)
        .onDelete('CASCADE');

      /*
       * The address the link was sent to. If the user's email changes,
       * old links stop working.
       */
      table.string('email', 255).notNullable();

      table.string('token_hash', 64).notNullable().unique();

      table.timestamp('expires_at', { useTz: true }).notNullable();

      table.timestamp('used_at', { useTz: true }).nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(
        ['user_id', 'created_at'],
        'idx_sec_email_verif_user_created',
      );
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('sec_email_verification_tokens');

  await knex.schema.withSchema(APP_SCHEMA).alterTable('sec_users', (table) => {
    table.dropColumn('email_verified_at');
  });
}

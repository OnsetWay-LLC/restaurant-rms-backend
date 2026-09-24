import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_mfa_enrollments';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('user_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('CASCADE');

    table.string('method', 20).notNullable();

    /*
     * الـMFA secret لا يُخزن Plain Text.
     * يتم تشفيره قبل التخزين.
     */
    table.text('secret_encrypted').nullable();

    table.timestamp('verified_at', { useTz: true }).nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.unique(['user_id', 'method'], 'uq_sec_mfa_enrollments_user_method');

    table.index(['user_id'], 'idx_sec_mfa_enrollments_user');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_mfa_enrollments_method
    CHECK (
      method IN ('totp', 'sms')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

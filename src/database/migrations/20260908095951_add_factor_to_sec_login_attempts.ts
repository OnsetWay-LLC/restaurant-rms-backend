import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_login_attempts';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    /*
     * نوع العامل الذي تخصه المحاولة.
     *
     * السجلات القديمة كانت Password Login،
     * لذلك default = password.
     */
    table.string('factor', 20).notNullable().defaultTo('password');

    table.index(
      ['user_id', 'factor', 'attempted_at'],
      'idx_sec_login_attempts_user_factor_time',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_login_attempts_factor
    CHECK (
      factor IN (
        'password',
        'mfa'
      )
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    DROP CONSTRAINT IF EXISTS chk_sec_login_attempts_factor
  `);

  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.dropIndex(
      ['user_id', 'factor', 'attempted_at'],
      'idx_sec_login_attempts_user_factor_time',
    );

    table.dropColumn('factor');
  });
}

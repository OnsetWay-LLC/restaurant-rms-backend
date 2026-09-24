import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_sessions';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    /*
     * null:
     * Session لم تمر بـMFA.
     *
     * Date:
     * MFA تم اجتيازها لهذه Session.
     */
    table
      .timestamp('mfa_satisfied_at', {
        useTz: true,
      })
      .nullable();

    table.index(['user_id', 'mfa_satisfied_at'], 'idx_sec_sessions_user_mfa');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table.dropIndex(
      ['user_id', 'mfa_satisfied_at'],
      'idx_sec_sessions_user_mfa',
    );

    table.dropColumn('mfa_satisfied_at');
  });
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_refresh_token_history';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('session_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_sessions`)
      .onDelete('CASCADE');

    /*
     * SHA-256 hash للـRefresh Token القديمة
     * التي تم استخدامها بنجاح.
     *
     * لا نخزن الـraw refresh token أبدًا.
     */
    table.string('token_hash', 64).notNullable();

    /*
     * متى تم استهلاك هذه Refresh Token.
     */
    table
      .timestamp('consumed_at', {
        useTz: true,
      })
      .notNullable()
      .defaultTo(knex.fn.now());

    /*
     * متى تنتهي صلاحية الـSession / Token family.
     * يفيد لاحقًا في تنظيف السجلات القديمة.
     */
    table
      .timestamp('expires_at', {
        useTz: true,
      })
      .notNullable();

    /*
     * نفس الـRefresh Token hash
     * لا يجب أن تسجل مرتين.
     */
    table.unique(['token_hash'], {
      indexName: 'uq_sec_refresh_token_history_token_hash',
    });

    /*
     * للبحث السريع بتاريخ Session معينة.
     */
    table.index(['session_id'], 'idx_sec_refresh_token_history_session');

    /*
     * يفيد لاحقًا في cleanup للسجلات المنتهية.
     */
    table.index(['expires_at'], 'idx_sec_refresh_token_history_expires');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_sessions';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('user_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('CASCADE');

    /*
     * حسب الـSRS هذا يشير إلى mob_device،
     * وليس dev_devices.
     * سيتم إضافة الـForeign Key لاحقاً
     * بعد إنشاء mob_devices.
     */
    table.uuid('device_id').nullable();

    /*
     * نخزن Hash للـRefresh Token فقط.
     * لا يتم تخزين الـToken الأصلي.
     */
    table.string('refresh_token_hash', 255).notNullable();

    table
      .timestamp('issued_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    /*
     * انتهاء Session / Refresh Token.
     * Access Token نفسه مدته القصيرة
     * يتم تحديدها عند إصدار JWT.
     */
    table.timestamp('expires_at', { useTz: true }).notNullable();

    table.timestamp('revoked_at', { useTz: true }).nullable();

    /*
     * من قام بالإبطال:
     * user / security admin / system
     * سنعالج القيمة بالتطبيق لاحقاً.
     */
    table.string('revoked_by', 100).nullable();

    table
      .timestamp('last_active_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.specificType('ip_address', 'inet').nullable();

    table.index(['user_id', 'expires_at'], 'idx_sec_sessions_user_expires');

    table.index(['user_id', 'revoked_at'], 'idx_sec_sessions_user_revoked');

    table.index(['device_id'], 'idx_sec_sessions_device');

    table.index(['expires_at'], 'idx_sec_sessions_expires');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_sessions_expiry
    CHECK (
      expires_at > issued_at
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_sessions_revocation
    CHECK (
      revoked_at IS NULL
      OR revoked_at >= issued_at
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

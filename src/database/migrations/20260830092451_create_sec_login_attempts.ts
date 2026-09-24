import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_login_attempts';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    /*
     * Nullable لأن محاولة الدخول قد تكون
     * لحساب غير موجود أصلًا.
     */
    table
      .uuid('user_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('SET NULL');

    /*
     * القيمة المستخدمة في محاولة الدخول.
     * لا نخزن كلمة المرور هنا أبدًا.
     */
    table.string('identifier', 255).notNullable();

    table.boolean('succeeded').notNullable().defaultTo(false);

    table.specificType('ip_address', 'inet').nullable();

    /*
     * حسب SRS يشير لاحقًا إلى mob_device.
     * لذلك لا نضيف FK الآن.
     */
    table.uuid('device_id').nullable();

    table
      .timestamp('attempted_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.index(
      ['user_id', 'attempted_at'],
      'idx_sec_login_attempts_user_time',
    );

    table.index(
      ['identifier', 'attempted_at'],
      'idx_sec_login_attempts_identifier_time',
    );

    table.index(
      ['ip_address', 'attempted_at'],
      'idx_sec_login_attempts_ip_time',
    );
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

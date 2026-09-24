import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_users';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('employee_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.hr_employees`)
      .onDelete('SET NULL');

    table.string('username', 100).notNullable().unique();

    table.string('email', 255).nullable().unique();

    table.string('phone', 30).nullable().unique();

    table.string('full_name', 200).notNullable();

    table.string('password_hash', 255).nullable();

    table.timestamp('password_changed_at', { useTz: true }).nullable();

    table.string('pin_hash', 255).nullable();

    table.timestamp('pin_changed_at', { useTz: true }).nullable();

    table.boolean('mfa_enabled').notNullable().defaultTo(false);

    /*
     * Reference فقط للـMFA secret.
     * لا نخزن الـsecret كنص صريح هنا.
     */
    table.string('mfa_secret_ref', 255).nullable();

    table
      .uuid('default_branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('SET NULL');

    /*
     * لغة واجهة المستخدم المفضلة.
     * لا علاقة لها بلغة البيانات المخزنة.
     */
    table.string('locale_code', 20).nullable();

    table.string('status', 20).notNullable().defaultTo('active');

    table.integer('failed_login_count').notNullable().defaultTo(0);

    table.timestamp('locked_until', { useTz: true }).nullable();

    table.timestamp('last_login_at', { useTz: true }).nullable();

    table.boolean('must_change_password').notNullable().defaultTo(true);

    table.timestamp('deactivated_at', { useTz: true }).nullable();

    table.string('deactivated_reason', 255).nullable();

    /*
     * Self references.
     * سنضيف الـForeign Keys بعد إنشاء الجدول
     * لأن created_by / updated_by يشيران إلى sec_users نفسه.
     */
    table.uuid('created_by').nullable();

    table.uuid('updated_by').nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(['employee_id'], 'idx_sec_users_employee');

    table.index(['default_branch_id'], 'idx_sec_users_default_branch');

    table.index(['status'], 'idx_sec_users_status');

    table.index(['locked_until'], 'idx_sec_users_locked_until');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_users_status
    CHECK (
      status IN (
        'active',
        'suspended',
        'terminated'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_users_failed_login_count
    CHECK (
      failed_login_count >= 0
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_users_login_identifier
    CHECK (
      email IS NOT NULL
      OR phone IS NOT NULL
    )
  `);

  await knex.schema.withSchema(APP_SCHEMA).alterTable(TABLE_NAME, (table) => {
    table
      .foreign('created_by', 'fk_sec_users_created_by')
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('SET NULL');

    table
      .foreign('updated_by', 'fk_sec_users_updated_by')
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('SET NULL');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

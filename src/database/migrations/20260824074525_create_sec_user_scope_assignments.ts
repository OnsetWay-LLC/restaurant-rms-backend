import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_user_scope_assignments';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('user_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('CASCADE');

    table
      .uuid('role_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_roles`)
      .onDelete('CASCADE');

    table.string('scope_type', 20).notNullable();

    table
      .uuid('branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    /*
     * سيتم ربطه لاحقاً بـ dev_devices
     * بعد إنشاء Device module.
     */
    table.uuid('station_id').nullable();

    table
      .timestamp('effective_from', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('effective_to', { useTz: true }).nullable();

    table
      .uuid('created_by')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('SET NULL');

    table
      .uuid('updated_by')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('SET NULL');

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(
      ['user_id', 'effective_to'],
      'idx_sec_user_scope_assignments_user',
    );

    table.index(['role_id'], 'idx_sec_user_scope_assignments_role');

    table.index(['branch_id'], 'idx_sec_user_scope_assignments_branch');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_user_scope_type
    CHECK (
      scope_type IN (
        'tenant',
        'branch',
        'station'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_user_scope_assignment
    CHECK (
      (
        scope_type = 'tenant'
        AND branch_id IS NULL
        AND station_id IS NULL
      )
      OR
      (
        scope_type = 'branch'
        AND branch_id IS NOT NULL
        AND station_id IS NULL
      )
      OR
      (
        scope_type = 'station'
        AND branch_id IS NOT NULL
        AND station_id IS NOT NULL
      )
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_sec_user_scope_assignments_active
    ON ${APP_SCHEMA}.${TABLE_NAME} (
      user_id,
      role_id,
      scope_type,
      COALESCE(
        branch_id,
        '00000000-0000-0000-0000-000000000000'::uuid
      ),
      COALESCE(
        station_id,
        '00000000-0000-0000-0000-000000000000'::uuid
      )
    )
    WHERE effective_to IS NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

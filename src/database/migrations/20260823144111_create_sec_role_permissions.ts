import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_role_permissions';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('role_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_roles`)
      .onDelete('CASCADE');

    table
      .uuid('permission_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_permissions`)
      .onDelete('RESTRICT');

    table.string('effect', 10).notNullable().defaultTo('allow');

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .uuid('created_by')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.sec_users`)
      .onDelete('SET NULL');

    table.unique(
      ['role_id', 'permission_id'],
      'uq_sec_role_permissions_role_permission',
    );

    table.index(['permission_id'], 'idx_sec_role_permissions_permission');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_role_permissions_effect
    CHECK (
      effect IN ('allow', 'deny')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_roles';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.string('code', 100).notNullable().unique();

    table.string('name', 150).notNullable().unique();

    table.text('description').nullable();

    table
      .uuid('parent_role_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('RESTRICT');

    table.boolean('is_system_role').notNullable().defaultTo(false);

    table.boolean('is_active').notNullable().defaultTo(true);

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

    table.index(['parent_role_id'], 'idx_sec_roles_parent');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_sec_roles_not_own_parent
    CHECK (
      parent_role_id IS NULL
      OR parent_role_id <> id
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'dev_device_agents';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('branch_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    table.string('workstation_code', 50).notNullable();

    table.string('hostname', 255).nullable();

    table.string('os', 100).nullable();

    table.string('agent_version', 20).notNullable();

    table.uuid('install_token').notNullable().unique();

    table.timestamp('last_heartbeat_at', { useTz: true }).nullable();

    table.string('status', 20).notNullable().defaultTo('unknown');

    table.timestamp('bound_at', { useTz: true }).nullable();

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

    table.index(['branch_id', 'status'], 'idx_dev_device_agents_branch_status');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_dev_device_agents_status
    CHECK (
      status IN (
        'online',
        'offline',
        'unknown'
      )
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

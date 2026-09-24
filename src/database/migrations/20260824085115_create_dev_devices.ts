import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'dev_devices';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('branch_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    table.string('device_type', 30).notNullable();

    table.string('name', 100).notNullable();

    table.string('driver_key', 100).notNullable();

    table.string('connection_type', 20).notNullable();

    table.specificType('ip_address', 'inet').nullable();

    table.integer('port').nullable();

    table.string('mac_address', 17).nullable();

    table.string('status', 20).notNullable().defaultTo('unknown');

    table.timestamp('last_seen_at', { useTz: true }).nullable();

    table.boolean('is_active').notNullable().defaultTo(true);

    table
      .uuid('agent_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.dev_device_agents`)
      .onDelete('SET NULL');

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

    table.index(['branch_id', 'device_type'], 'idx_dev_devices_branch_type');

    table.index(['agent_id'], 'idx_dev_devices_agent');

    table.index(['status'], 'idx_dev_devices_status');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_dev_devices_type
    CHECK (
      device_type IN (
        'printer_receipt',
        'printer_kitchen',
        'scale',
        'cash_drawer',
        'barcode_scanner',
        'customer_display',
        'payment_terminal'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_dev_devices_connection_type
    CHECK (
      connection_type IN (
        'usb',
        'network',
        'bluetooth',
        'serial'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_dev_devices_status
    CHECK (
      status IN (
        'online',
        'offline',
        'unknown'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_dev_devices_port
    CHECK (
      port IS NULL
      OR (
        port >= 1
        AND port <= 65535
      )
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}

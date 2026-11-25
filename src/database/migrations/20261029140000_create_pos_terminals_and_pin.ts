import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-0 — POS terminals (the registered cashier / waiter devices) and the
 * PIN-login trail (FR-POS-021, FR-POS-019 device numbering).
 *
 * - pos_terminals is NOT dev_devices: dev_devices holds the peripherals
 *   (printers, scale, drawer). A terminal is the screen a user signs in on.
 *   Its id is the "device id" stored on the session and, later, on orders
 *   and cash sessions.
 * - The terminal's secret (device token) is shown once; only its SHA-256 is
 *   stored.
 * - The PIN hash itself lives on sec_users (pin_hash, pin_changed_at).
 * - PIN attempts are kept in pos_pin_login_attempts (sec_login_attempts and
 *   the password / MFA lockout are not touched).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).createTable('pos_terminals', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table
      .uuid('branch_id')
      .notNullable()
      .references('id')
      .inTable(`${APP}.branches`)
      .onDelete('RESTRICT');
    table.string('terminal_code', 30).notNullable();
    table.string('name', 100).notNullable();
    table.string('status', 20).notNullable().defaultTo('active');
    table.string('token_hash', 64).notNullable().unique();
    table.timestamp('token_rotated_at', { useTz: true }).nullable();
    table.timestamp('last_seen_at', { useTz: true }).nullable();
    table.string('last_ip', 45).nullable();
    table.timestamp('revoked_at', { useTz: true }).nullable();
    table.text('revoked_reason').nullable();
    table
      .uuid('registered_by')
      .nullable()
      .references('id')
      .inTable(`${APP}.sec_users`)
      .onDelete('SET NULL');
    table
      .uuid('revoked_by')
      .nullable()
      .references('id')
      .inTable(`${APP}.sec_users`)
      .onDelete('SET NULL');
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP}.pos_terminals
      ADD CONSTRAINT ck_pos_terminals_status CHECK (status IN ('active','revoked'));
    CREATE UNIQUE INDEX ux_pos_terminals_branch_code
      ON ${APP}.pos_terminals (branch_id, lower(terminal_code));
    CREATE INDEX ix_pos_terminals_branch ON ${APP}.pos_terminals (branch_id, status);
  `);

  await knex.schema
    .withSchema(APP)
    .createTable('pos_pin_login_attempts', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('terminal_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.pos_terminals`)
        .onDelete('CASCADE');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.branches`);
      table
        .uuid('user_id')
        .nullable()
        .references('id')
        .inTable(`${APP}.sec_users`)
        .onDelete('SET NULL');
      table.string('purpose', 20).notNullable().defaultTo('login');
      table.boolean('success').notNullable();
      table.string('failure_reason', 30).nullable();
      table.string('ip_address', 45).nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.raw(`
    ALTER TABLE ${APP}.pos_pin_login_attempts
      ADD CONSTRAINT ck_pos_pin_attempt_purpose CHECK (purpose IN ('login','approval'));
    CREATE INDEX ix_pos_pin_attempts_terminal
      ON ${APP}.pos_pin_login_attempts (terminal_id, created_at DESC);
    CREATE INDEX ix_pos_pin_attempts_user
      ON ${APP}.pos_pin_login_attempts (user_id, created_at DESC);

  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).dropTableIfExists('pos_pin_login_attempts');
  await knex.schema.withSchema(APP).dropTableIfExists('pos_terminals');
}

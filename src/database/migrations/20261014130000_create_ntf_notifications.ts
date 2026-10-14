import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

const CATEGORIES = `('approvals', 'my_requests', 'attendance', 'payroll', 'performance', 'documents', 'inventory', 'transfers', 'accounting', 'security', 'announcements')`;

/*
 * NTF part N-1 — in-app notification center (team lead decision
 * 2026-10-14; frontend contract).
 * - ntf_notifications: one row per event (type + params, no ready text:
 *   the frontend writes the sentence in the user's language).
 * - ntf_recipients: one row per user; read / archive / resolved state.
 *   A row can hold a group of events of the same group_key (one hour):
 *   notification_id is the latest, notification_ids all of them.
 * - ntf_user_preferences: categories on/off, muted types, quiet hours.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('ntf_notifications', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('type', 80).notNullable();
      table.string('category', 30).notNullable();
      table.string('priority', 10).notNullable();
      table.jsonb('params').notNullable().defaultTo('{}');
      table.string('entity_kind', 40).nullable();
      table.string('entity_id', 100).nullable();
      table.string('entity_label', 150).nullable();
      table
        .uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('SET NULL');
      table.uuid('actor_user_id').nullable();
      table.string('group_key', 200).nullable();
      table.string('dedupe_key', 200).nullable().unique();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['entity_kind', 'entity_id'], 'idx_ntf_notifications_entity');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.ntf_notifications
    ADD CONSTRAINT chk_ntf_notifications_category CHECK (category IN ${CATEGORIES}),
    ADD CONSTRAINT chk_ntf_notifications_priority CHECK (priority IN ('urgent', 'action', 'info'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('ntf_recipients', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('notification_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.ntf_notifications`)
        .onDelete('CASCADE');
      table.specificType('notification_ids', 'uuid[]').notNullable();
      table
        .uuid('user_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.sec_users`)
        .onDelete('CASCADE');
      table.string('group_key', 200).nullable();
      table.timestamp('read_at', { useTz: true }).nullable();
      table.timestamp('archived_at', { useTz: true }).nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table
        .specificType('delivered_channels', 'varchar(10)[]')
        .notNullable()
        .defaultTo(knex.raw(`ARRAY['in_app']::varchar(10)[]`));
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.raw(`
    CREATE INDEX idx_ntf_recipients_inbox
      ON ${APP_SCHEMA}.ntf_recipients (user_id, archived_at, created_at DESC, id DESC);
    CREATE INDEX idx_ntf_recipients_unread
      ON ${APP_SCHEMA}.ntf_recipients (user_id, read_at);
    CREATE INDEX idx_ntf_recipients_group
      ON ${APP_SCHEMA}.ntf_recipients (user_id, group_key, created_at DESC)
      WHERE group_key IS NOT NULL;
    CREATE INDEX idx_ntf_recipients_ids
      ON ${APP_SCHEMA}.ntf_recipients USING GIN (notification_ids);
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('ntf_user_preferences', (table) => {
      table
        .uuid('user_id')
        .primary()
        .references('id')
        .inTable(`${APP_SCHEMA}.sec_users`)
        .onDelete('CASCADE');
      table.jsonb('categories').notNullable().defaultTo('{}');
      table
        .specificType('muted_types', 'varchar(80)[]')
        .notNullable()
        .defaultTo(knex.raw(`'{}'::varchar(80)[]`));
      table.boolean('quiet_enabled').notNullable().defaultTo(false);
      table.string('quiet_from', 5).nullable();
      table.string('quiet_to', 5).nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('ntf_user_preferences')
    .dropTableIfExists('ntf_recipients')
    .dropTableIfExists('ntf_notifications');
}

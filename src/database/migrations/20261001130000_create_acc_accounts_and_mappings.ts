import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-ACC-001 / 002 / 003 — chart of accounts and account mapping.
 *
 * Project adaptations:
 * - Plural table names, no tenant_id (DB-per-restaurant), single `name`.
 * - The SRS has no DDL for these tables; columns follow the FR
 *   "data impact" lines (acc_account.code/name/account_type/
 *   normal_balance/parent_account_id/level/is_postable,
 *   acc_account_mapping.mapping_key/account_id/branch_id).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable('acc_accounts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    t.string('code', 20).notNullable().unique('uq_acc_accounts_code');
    t.string('name', 200).notNullable();

    t.string('account_type', 20).notNullable();
    t.string('normal_balance', 10).notNullable();

    t.uuid('parent_account_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`)
      .onDelete('RESTRICT');

    t.smallint('level').notNullable();

    /*
     * Only leaf accounts can be posted to (BR-ACC-02).
     */
    t.boolean('is_postable').notNullable().defaultTo(true);

    /*
     * The 5 root accounts (one per type) cannot be changed.
     */
    t.boolean('is_system').notNullable().defaultTo(false);

    t.boolean('is_active').notNullable().defaultTo(true);

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
    ADD CONSTRAINT chk_acc_accounts_type CHECK (
      account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')
    ),
    ADD CONSTRAINT chk_acc_accounts_normal_balance CHECK (
      normal_balance IN ('debit', 'credit')
    ),
    ADD CONSTRAINT chk_acc_accounts_level CHECK (level BETWEEN 1 AND 5),
    ADD CONSTRAINT chk_acc_accounts_code_numeric CHECK (code ~ '^[0-9]+$'),
    ADD CONSTRAINT chk_acc_accounts_root CHECK (
      (level = 1 AND parent_account_id IS NULL)
      OR (level > 1 AND parent_account_id IS NOT NULL)
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_accounts_parent
    ON ${APP_SCHEMA}.acc_accounts (parent_account_id)
  `);

  /*
   * FR-ACC-003 — one account per key, globally or per branch.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_account_mappings', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.string('mapping_key', 60).notNullable();

      t.uuid('account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');

      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');

      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('updated_by').nullable();
    });

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_account_mappings_default
    ON ${APP_SCHEMA}.acc_account_mappings (mapping_key)
    WHERE branch_id IS NULL
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_account_mappings_branch
    ON ${APP_SCHEMA}.acc_account_mappings (mapping_key, branch_id)
    WHERE branch_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_account_mappings');

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('acc_accounts');
}

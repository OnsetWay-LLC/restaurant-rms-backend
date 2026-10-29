import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC-ENT — one chart of accounts per entity (ERP design 2026-10-22).
 *
 * - The mother (the head-office branch) and every branch have their own
 *   book: acc_books (mode auto / semi / scratch), accounts, mappings
 *   and journal entries.
 * - 4 fixed levels (1 / 2 / 4 / 7 digits); posting on level 4 only.
 * - Operations between the mother and a branch post one entry in each
 *   book (جاري الفروع 1108 ↔ جاري المركز 2105), grouped by
 *   posting_group_id.
 *
 * The existing accounting data was test data: it is wiped (approved by
 * the owner 2026-10-22). Fiscal settings, periods and exchange rates
 * are kept.
 */
export async function up(knex: Knex): Promise<void> {
  /* ---------------------------- wipe ---------------------------- */

  /*
   * Every nullable column of another table that points to the
   * accounting tables is cleared first (suppliers, advances, payroll,
   * delivery companies…).
   */
  const refs = await knex.raw<{
    rows: { table_name: string; column_name: string }[];
  }>(`
    SELECT c.conrelid::regclass::text AS table_name,
           a.attname                  AS column_name
      FROM pg_constraint c
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f'
       AND c.confrelid IN (
         '${APP_SCHEMA}.acc_accounts'::regclass,
         '${APP_SCHEMA}.acc_journal_entries'::regclass,
         '${APP_SCHEMA}.acc_journal_lines'::regclass
       )
       AND c.conrelid NOT IN (
         '${APP_SCHEMA}.acc_accounts'::regclass,
         '${APP_SCHEMA}.acc_journal_entries'::regclass,
         '${APP_SCHEMA}.acc_journal_lines'::regclass,
         '${APP_SCHEMA}.acc_account_mappings'::regclass
       )
  `);

  for (const ref of refs.rows) {
    await knex.raw(
      `UPDATE ${ref.table_name} SET ?? = NULL WHERE ?? IS NOT NULL`,
      [ref.column_name, ref.column_name],
    );
  }

  /*
   * TRUNCATE does not fire the row guards of posted entries. The
   * accounts are referenced by other tables (suppliers, advances…), so
   * they are deleted row by row, deepest level first.
   */
  await knex.raw(`
    TRUNCATE ${APP_SCHEMA}.acc_journal_lines,
             ${APP_SCHEMA}.acc_journal_entries,
             ${APP_SCHEMA}.acc_account_mappings
  `);
  await deleteAccounts(knex);

  await knex.raw(`DELETE FROM ${APP_SCHEMA}.acc_fx_rate_snapshots`);

  /* plain references to journal entries (no foreign key) */
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.hr_payroll_runs SET journal_entry_id = NULL
     WHERE journal_entry_id IS NOT NULL;
    UPDATE ${APP_SCHEMA}.adv_advance_requests SET disbursement_journal_entry_id = NULL
     WHERE disbursement_journal_entry_id IS NOT NULL;
    UPDATE ${APP_SCHEMA}.adv_repayment_transactions
       SET journal_entry_id = NULL, account_id = NULL
     WHERE journal_entry_id IS NOT NULL OR account_id IS NOT NULL;
    DELETE FROM ${APP_SCHEMA}.ntf_notifications
     WHERE entity_kind IN ('journal_entry', 'account_mapping');
  `);

  /*
   * The finance manager becomes the CFO (same role, its users keep it).
   */
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.sec_roles
       SET code = 'CFO', name = 'Chief Financial Officer'
     WHERE code = 'FINANCE_MANAGER'
       AND NOT EXISTS (SELECT 1 FROM ${APP_SCHEMA}.sec_roles WHERE code = 'CFO')
  `);

  /* ---------------------------- books --------------------------- */

  await knex.schema.withSchema(APP_SCHEMA).createTable('acc_books', (t) => {
    t.uuid('branch_id')
      .primary()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    /* the head-office branch */
    t.boolean('is_mother').notNullable().defaultTo(false);

    /* auto · semi · scratch — chosen once, never changes */
    t.string('mode', 10).notNullable();

    /* scratch: the branch uses a linked copy of the mother's chart */
    t.boolean('linked_to_mother').notNullable().defaultTo(false);

    /* scratch: the level-1 numbers chosen by the user, per type code */
    t.jsonb('root_codes').nullable();

    /* the cashier box: one account for the branch or one per drawer */
    t.string('cash_account_mode', 20).notNullable().defaultTo('per_branch');

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_books
    ADD CONSTRAINT chk_acc_books_mode CHECK (mode IN ('auto', 'semi', 'scratch')),
    ADD CONSTRAINT chk_acc_books_linked CHECK (NOT linked_to_mother OR mode = 'scratch'),
    ADD CONSTRAINT chk_acc_books_cash CHECK (cash_account_mode IN ('per_branch', 'per_drawer'))
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_books_mother
    ON ${APP_SCHEMA}.acc_books (is_mother) WHERE is_mother
  `);

  /* --------------------------- accounts ------------------------- */

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
    DROP CONSTRAINT IF EXISTS uq_acc_accounts_code,
    DROP CONSTRAINT IF EXISTS chk_acc_accounts_type,
    DROP CONSTRAINT IF EXISTS chk_acc_accounts_level
  `);

  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_accounts', (t) => {
    t.uuid('book_branch_id')
      .notNullable()
      .references('branch_id')
      .inTable(`${APP_SCHEMA}.acc_books`)
      .onDelete('RESTRICT');

    /* the template code of the type node (levels 1–3) it belongs to */
    t.string('type_code', 20).nullable();

    /* posting rule key of a system account (one per book) */
    t.string('system_key', 60).nullable();

    /* 1108 — the mother's current account of this branch */
    t.uuid('counterpart_branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    /* balance_sheet · income_statement */
    t.string('statement', 20).notNullable();

    /* the «أخرى» bucket of its level */
    t.boolean('is_other').notNullable().defaultTo(false);

    /* linked copy: created by the mother, read-only in the branch */
    t.boolean('from_mother').notNullable().defaultTo(false);

    /* scratch branch: the mother account it is consolidated into */
    t.string('mother_account_code', 20).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
    ADD CONSTRAINT chk_acc_accounts_type CHECK (
      account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense', 'other')
    ),
    ADD CONSTRAINT chk_acc_accounts_level CHECK (level BETWEEN 1 AND 4),
    ADD CONSTRAINT chk_acc_accounts_statement CHECK (
      statement IN ('balance_sheet', 'income_statement')
    ),
    ADD CONSTRAINT chk_acc_accounts_postable CHECK (is_postable = (level = 4))
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_accounts_book_code
    ON ${APP_SCHEMA}.acc_accounts (book_branch_id, code)
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_accounts_book_system_key
    ON ${APP_SCHEMA}.acc_accounts (book_branch_id, system_key)
    WHERE system_key IS NOT NULL
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_accounts_book_counterpart
    ON ${APP_SCHEMA}.acc_accounts (book_branch_id, counterpart_branch_id)
    WHERE counterpart_branch_id IS NOT NULL
  `);

  /* --------------------------- mappings ------------------------- */

  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_account_mappings_default;
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_account_mappings_branch;
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_account_mappings', (t) => {
      t.dropColumn('branch_id');
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');
      t.unique(['book_branch_id', 'mapping_key'], {
        indexName: 'uq_acc_account_mappings_book_key',
      });
    });

  /* ---------------------------- entries ------------------------- */

  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_journal_entries_source`,
  );

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_entries', (t) => {
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');

      /* one operation across books (mother ↔ branch) */
      t.uuid('posting_group_id').nullable();
    });

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_journal_entries_source
    ON ${APP_SCHEMA}.acc_journal_entries (source_module, source_event_id, book_branch_id)
    WHERE source_event_id IS NOT NULL
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_entries_book
    ON ${APP_SCHEMA}.acc_journal_entries (book_branch_id, entry_date)
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_entries_group
    ON ${APP_SCHEMA}.acc_journal_entries (posting_group_id)
    WHERE posting_group_id IS NOT NULL
  `);

  await knex.raw(guardFunction(true));

  /* ---------------------- supplier accounts --------------------- */

  /*
   * Every supplier has a payable account in each book that receives
   * from it (pur_suppliers.payable_account_id = the mother's one).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_supplier_accounts', (t) => {
      t.uuid('supplier_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.pur_suppliers`)
        .onDelete('CASCADE');
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');
      t.uuid('account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('CASCADE');
      t.primary(['supplier_id', 'book_branch_id']);
    });

  /* ------------------------- other settings --------------------- */

  /*
   * Stock and cost accounts per item class (food / beverage /
   * packaging). NULL = food.
   */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.string('accounting_class', 20).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_items
    ADD CONSTRAINT chk_inv_items_accounting_class CHECK (
      accounting_class IS NULL
      OR accounting_class IN ('food', 'beverage', 'packaging')
    )
  `);

  /*
   * Payroll prepared at the mother — chosen by the CFO:
   * branch → each branch's book carries its salaries expense;
   * mother → the whole payroll stays in the mother's book.
   */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    t.string('payroll_posting_mode', 10).notNullable().defaultTo('branch');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_settings
    ADD CONSTRAINT chk_acc_settings_payroll_mode CHECK (
      payroll_posting_mode IN ('branch', 'mother')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.sec_roles
       SET code = 'FINANCE_MANAGER', name = 'Finance Manager'
     WHERE code = 'CFO'
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_settings
    DROP CONSTRAINT IF EXISTS chk_acc_settings_payroll_mode
  `);
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    t.dropColumn('payroll_posting_mode');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_items
    DROP CONSTRAINT IF EXISTS chk_inv_items_accounting_class
  `);
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_items', (t) => {
    t.dropColumn('accounting_class');
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_supplier_accounts');

  /* back to the single chart: the per-entity data cannot be kept */
  await knex.raw(`
    TRUNCATE ${APP_SCHEMA}.acc_journal_lines,
             ${APP_SCHEMA}.acc_journal_entries,
             ${APP_SCHEMA}.acc_account_mappings
  `);
  await knex.raw(
    `UPDATE ${APP_SCHEMA}.pur_suppliers SET payable_account_id = NULL`,
  );
  await deleteAccounts(knex);

  await knex.raw(guardFunction(false));

  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_journal_entries_source`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_entries', (t) => {
      t.dropColumn('posting_group_id');
      t.dropColumn('book_branch_id');
    });
  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_journal_entries_source
    ON ${APP_SCHEMA}.acc_journal_entries (source_module, source_event_id)
    WHERE source_event_id IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_account_mappings', (t) => {
      t.dropUnique(
        ['book_branch_id', 'mapping_key'],
        'uq_acc_account_mappings_book_key',
      );
      t.dropColumn('book_branch_id');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
    });
  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_account_mappings_default
    ON ${APP_SCHEMA}.acc_account_mappings (mapping_key) WHERE branch_id IS NULL
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_account_mappings_branch
    ON ${APP_SCHEMA}.acc_account_mappings (mapping_key, branch_id) WHERE branch_id IS NOT NULL
  `);

  await knex.raw(`
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_accounts_book_code;
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_accounts_book_system_key;
    DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_accounts_book_counterpart;
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
      DROP CONSTRAINT IF EXISTS chk_acc_accounts_type,
      DROP CONSTRAINT IF EXISTS chk_acc_accounts_level,
      DROP CONSTRAINT IF EXISTS chk_acc_accounts_statement,
      DROP CONSTRAINT IF EXISTS chk_acc_accounts_postable;
  `);
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_accounts', (t) => {
    t.dropColumn('mother_account_code');
    t.dropColumn('from_mother');
    t.dropColumn('is_other');
    t.dropColumn('statement');
    t.dropColumn('counterpart_branch_id');
    t.dropColumn('system_key');
    t.dropColumn('type_code');
    t.dropColumn('book_branch_id');
  });
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
    ADD CONSTRAINT uq_acc_accounts_code UNIQUE (code),
    ADD CONSTRAINT chk_acc_accounts_type CHECK (
      account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')
    ),
    ADD CONSTRAINT chk_acc_accounts_level CHECK (level BETWEEN 1 AND 5)
  `);

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('acc_books');
}

/*
 * Children before parents (parent_account_id is ON DELETE RESTRICT).
 */
async function deleteAccounts(knex: Knex): Promise<void> {
  for (let level = 5; level >= 1; level -= 1) {
    await knex.raw(`DELETE FROM ${APP_SCHEMA}.acc_accounts WHERE level = ?`, [
      level,
    ]);
  }
}

/*
 * BR-ACC-11 — a posted entry is immutable (its book and group too).
 */
function guardFunction(withBook: boolean): string {
  const extra = withBook ? ', NEW.book_branch_id, NEW.posting_group_id' : '';
  const extraOld = withBook ? ', OLD.book_branch_id, OLD.posting_group_id' : '';

  return `
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.acc_journal_entries_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status IN ('posted', 'reversed') THEN
          RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries cannot be deleted'
            USING ERRCODE = 'P0001';
        END IF;

        RETURN OLD;
      END IF;

      IF OLD.status = 'reversed' THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: reversed entries cannot be changed'
          USING ERRCODE = 'P0001';
      END IF;

      IF OLD.status = 'posted' AND (
        NEW.status <> 'reversed'
        OR NEW.reversed_by_entry_id IS NULL
        OR (
          NEW.entry_number, NEW.entry_date, NEW.period_id, NEW.entry_type,
          NEW.description, NEW.source_module, NEW.source_event_id,
          NEW.total_debit, NEW.total_credit, NEW.reverses_entry_id,
          NEW.posted_at, NEW.posted_by, NEW.has_fx, NEW.fx_is_stale${extra}
        ) IS DISTINCT FROM (
          OLD.entry_number, OLD.entry_date, OLD.period_id, OLD.entry_type,
          OLD.description, OLD.source_module, OLD.source_event_id,
          OLD.total_debit, OLD.total_credit, OLD.reverses_entry_id,
          OLD.posted_at, OLD.posted_by, OLD.has_fx, OLD.fx_is_stale${extraOld}
        )
      ) THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries can only be reversed'
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END;
    $$
  `;
}

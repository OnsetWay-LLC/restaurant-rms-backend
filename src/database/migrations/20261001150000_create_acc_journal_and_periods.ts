import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-ACC-004 / 007 / 008 / 009 / 025 — journal entries, fiscal periods
 * and accounting settings.
 *
 * Project decisions (team lead, 2026-10-01):
 * - Fiscal year = 12 monthly periods; the owner sets the start month.
 * - A period stays editable for `posting_grace_months` (default 2)
 *   after it ends, then it is locked for good.
 * - No tenant_id (DB-per-restaurant). Amounts NUMERIC(18,4).
 */
export async function up(knex: Knex): Promise<void> {
  /*
   * Single-row settings table (id = 1), like inv_settings.
   */
  await knex.schema.withSchema(APP_SCHEMA).createTable('acc_settings', (t) => {
    t.smallint('id').primary();

    /*
     * NULL until the owner sets it; posting is blocked until then.
     */
    t.smallint('fiscal_year_start_month').nullable();

    t.smallint('posting_grace_months').notNullable().defaultTo(2);

    /*
     * BR-ACC-09 — explicit exception for small restaurants.
     */
    t.boolean('allow_self_approval').notNullable().defaultTo(false);

    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_settings
    ADD CONSTRAINT chk_acc_settings_single_row CHECK (id = 1),
    ADD CONSTRAINT chk_acc_settings_start_month CHECK (
      fiscal_year_start_month IS NULL
      OR fiscal_year_start_month BETWEEN 1 AND 12
    ),
    ADD CONSTRAINT chk_acc_settings_grace CHECK (
      posting_grace_months BETWEEN 0 AND 12
    )
  `);

  await knex('acc_settings').withSchema(APP_SCHEMA).insert({ id: 1 });

  /*
   * FR-ACC-025 — monthly periods. `fiscal_year` is the calendar year in
   * which the fiscal year starts.
   */
  await knex.schema.withSchema(APP_SCHEMA).createTable('acc_periods', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    t.integer('fiscal_year').notNullable();
    t.smallint('period_number').notNullable();

    t.date('start_date').notNullable().unique('uq_acc_periods_start_date');
    t.date('end_date').notNullable();

    t.string('status', 20).notNullable().defaultTo('open');

    t.timestamp('closed_at', { useTz: true }).nullable();
    t.uuid('closed_by').nullable();
    t.timestamp('reopened_at', { useTz: true }).nullable();
    t.uuid('reopened_by').nullable();
    t.string('reopen_reason', 500).nullable();

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    t.unique(['fiscal_year', 'period_number'], {
      indexName: 'uq_acc_periods_year_number',
    });
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_periods
    ADD CONSTRAINT chk_acc_periods_number CHECK (period_number BETWEEN 1 AND 12),
    ADD CONSTRAINT chk_acc_periods_status CHECK (status IN ('open', 'closed')),
    ADD CONSTRAINT chk_acc_periods_dates CHECK (end_date >= start_date)
  `);

  /*
   * FR-ACC-004 / 007 — journal entry header.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_journal_entries', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.string('entry_number', 30)
        .notNullable()
        .unique('uq_acc_journal_entries_number');

      t.date('entry_date').notNullable();

      /*
       * Set when the entry is posted.
       */
      t.uuid('period_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_periods`)
        .onDelete('RESTRICT');

      t.string('entry_type', 20).notNullable();
      t.string('status', 20).notNullable();

      t.string('description', 500).nullable();

      /*
       * BR-ACC-06 — one entry per source event (automatic postings).
       */
      t.string('source_module', 30).nullable();
      t.string('source_event_id', 100).nullable();

      t.decimal('total_debit', 18, 4).notNullable();
      t.decimal('total_credit', 18, 4).notNullable();

      /*
       * FR-ACC-009 — reversal links.
       */
      t.uuid('reverses_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('RESTRICT');

      t.uuid('reversed_by_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('RESTRICT');

      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('created_by').nullable();
      t.timestamp('updated_at', { useTz: true }).nullable();
      t.uuid('updated_by').nullable();

      t.timestamp('submitted_at', { useTz: true }).nullable();
      t.uuid('submitted_by').nullable();
      t.timestamp('approved_at', { useTz: true }).nullable();
      t.uuid('approved_by').nullable();
      t.timestamp('rejected_at', { useTz: true }).nullable();
      t.uuid('rejected_by').nullable();
      t.string('rejection_reason', 500).nullable();
      t.timestamp('posted_at', { useTz: true }).nullable();
      t.uuid('posted_by').nullable();
      t.timestamp('reversed_at', { useTz: true }).nullable();
      t.uuid('reversed_by').nullable();
      t.string('reversal_reason', 500).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries
    ADD CONSTRAINT chk_acc_journal_entries_type CHECK (
      entry_type IN ('manual', 'inventory', 'reversal')
    ),
    ADD CONSTRAINT chk_acc_journal_entries_status CHECK (
      status IN ('draft', 'pending_approval', 'posted', 'reversed')
    ),
    ADD CONSTRAINT chk_acc_journal_entries_balanced CHECK (
      total_debit = total_credit AND total_debit > 0
    ),
    ADD CONSTRAINT chk_acc_journal_entries_posted_period CHECK (
      status NOT IN ('posted', 'reversed') OR period_id IS NOT NULL
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_journal_entries_source
    ON ${APP_SCHEMA}.acc_journal_entries (source_module, source_event_id)
    WHERE source_event_id IS NOT NULL
  `);

  /*
   * An entry can be reversed only once.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_acc_journal_entries_reverses
    ON ${APP_SCHEMA}.acc_journal_entries (reverses_entry_id)
    WHERE reverses_entry_id IS NOT NULL
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_entries_date
    ON ${APP_SCHEMA}.acc_journal_entries (entry_date)
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_entries_status
    ON ${APP_SCHEMA}.acc_journal_entries (status)
  `);

  /*
   * FR-ACC-008 — lines: exactly one of debit / credit is positive.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_journal_lines', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      t.uuid('entry_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('CASCADE');

      t.smallint('line_no').notNullable();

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

      t.decimal('debit', 18, 4).notNullable().defaultTo(0);
      t.decimal('credit', 18, 4).notNullable().defaultTo(0);

      t.string('description', 500).nullable();

      t.unique(['entry_id', 'line_no'], {
        indexName: 'uq_acc_journal_lines_entry_line',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_lines
    ADD CONSTRAINT chk_acc_journal_lines_amounts CHECK (
      debit >= 0 AND credit >= 0
      AND ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_lines_account
    ON ${APP_SCHEMA}.acc_journal_lines (account_id)
  `);

  /*
   * BR-ACC-11 — a posted entry cannot be changed or deleted.
   * The only allowed change is posted → reversed (with its link fields).
   */
  await knex.raw(`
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
          NEW.posted_at, NEW.posted_by
        ) IS DISTINCT FROM (
          OLD.entry_number, OLD.entry_date, OLD.period_id, OLD.entry_type,
          OLD.description, OLD.source_module, OLD.source_event_id,
          OLD.total_debit, OLD.total_credit, OLD.reverses_entry_id,
          OLD.posted_at, OLD.posted_by
        )
      ) THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries can only be reversed'
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END;
    $$
  `);

  await knex.raw(`
    CREATE TRIGGER trg_acc_journal_entries_guard
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.acc_journal_entries
    FOR EACH ROW
    EXECUTE FUNCTION ${APP_SCHEMA}.acc_journal_entries_guard()
  `);

  /*
   * Lines of a posted / reversed entry cannot be updated or deleted.
   */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.acc_journal_lines_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      parent_status text;
    BEGIN
      SELECT status INTO parent_status
        FROM ${APP_SCHEMA}.acc_journal_entries
       WHERE id = OLD.entry_id;

      IF parent_status IN ('posted', 'reversed') THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: lines of posted entries cannot be changed'
          USING ERRCODE = 'P0001';
      END IF;

      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;

      RETURN NEW;
    END;
    $$
  `);

  await knex.raw(`
    CREATE TRIGGER trg_acc_journal_lines_guard
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.acc_journal_lines
    FOR EACH ROW
    EXECUTE FUNCTION ${APP_SCHEMA}.acc_journal_lines_guard()
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_journal_lines');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_journal_entries');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('acc_periods');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('acc_settings');

  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.acc_journal_entries_guard()`,
  );
  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.acc_journal_lines_guard()`,
  );
}

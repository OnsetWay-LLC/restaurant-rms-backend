import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-ACC-025 — the formal fiscal-year close:
 *   request → approval (the approval posts the closing entry) →
 *   [reopen request → approval (reverses the closing entry)] → request…
 *
 * One row per (book, fiscal year); the history of every step is in the
 * append-only events table (the audit trail).
 *
 * Data safety: creates two new tables only. Years that were already
 * closed with the old one-step close (a posted, not reversed `closing`
 * entry) are imported as `closed` rows so that they are frozen too.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_fiscal_year_closes', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');
      t.integer('fiscal_year').notNullable();
      t.string('status', 20).notNullable();
      /* how many times this year was closed (a reopen + close = 2) */
      t.integer('generation').notNullable().defaultTo(1);

      t.uuid('requested_by').nullable();
      t.timestamp('requested_at', { useTz: true }).nullable();
      t.string('request_note', 500).nullable();

      t.uuid('approved_by').nullable();
      t.timestamp('approved_at', { useTz: true }).nullable();
      t.uuid('rejected_by').nullable();
      t.timestamp('rejected_at', { useTz: true }).nullable();
      t.string('reject_reason', 500).nullable();

      t.uuid('closing_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('RESTRICT');
      t.decimal('net_result', 18, 4).nullable();
      t.integer('accounts_closed').nullable();
      /* the approved picture of the year at the close */
      t.jsonb('snapshot').nullable();
      t.string('snapshot_hash', 64).nullable();

      t.uuid('reopen_requested_by').nullable();
      t.timestamp('reopen_requested_at', { useTz: true }).nullable();
      t.string('reopen_reason', 500).nullable();
      t.uuid('reopen_approved_by').nullable();
      t.timestamp('reopen_approved_at', { useTz: true }).nullable();
      t.uuid('reopen_reversal_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('RESTRICT');

      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      t.unique(['book_branch_id', 'fiscal_year'], {
        indexName: 'uq_acc_fiscal_year_closes_book_year',
      });
      t.index(['status'], 'idx_acc_fiscal_year_closes_status');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_fiscal_year_closes
    ADD CONSTRAINT chk_acc_fiscal_year_closes_status CHECK (
      status IN ('requested', 'rejected', 'closed', 'reopen_requested', 'reopened', 'cancelled')
    ),
    ADD CONSTRAINT chk_acc_fiscal_year_closes_year CHECK (fiscal_year BETWEEN 2000 AND 2200)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_fiscal_year_close_events', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('close_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_fiscal_year_closes`)
        .onDelete('RESTRICT');
      t.string('event_type', 30).notNullable();
      t.uuid('actor_id').nullable();
      /* clock_timestamp(): events of one transaction keep their order */
      t.timestamp('occurred_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.raw('clock_timestamp()'));
      t.string('note', 500).nullable();
      t.jsonb('payload').nullable();
      t.index(['close_id', 'occurred_at'], 'idx_acc_fy_close_events_close');
    });

  /* the audit trail is append-only */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.acc_fiscal_year_close_events_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'AUDIT_TRAIL_IMMUTABLE: close events cannot be changed or deleted'
        USING ERRCODE = 'P0001';
    END;
    $$
  `);
  await knex.raw(`
    CREATE TRIGGER trg_acc_fiscal_year_close_events_guard
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.acc_fiscal_year_close_events
    FOR EACH ROW
    EXECUTE FUNCTION ${APP_SCHEMA}.acc_fiscal_year_close_events_guard()
  `);

  /*
   * Years already closed with the old one-step close.
   */
  await knex.raw(`
    INSERT INTO ${APP_SCHEMA}.acc_fiscal_year_closes
      (book_branch_id, fiscal_year, status, requested_by, requested_at,
       approved_by, approved_at, closing_entry_id)
    SELECT DISTINCT ON (e.book_branch_id, p.fiscal_year)
           e.book_branch_id, p.fiscal_year, 'closed', e.posted_by, e.posted_at,
           e.posted_by, e.posted_at, e.id
      FROM ${APP_SCHEMA}.acc_journal_entries e
      JOIN ${APP_SCHEMA}.acc_periods p
        ON e.entry_date BETWEEN p.start_date AND p.end_date
     WHERE e.entry_type = 'closing'
       AND e.status = 'posted'
     ORDER BY e.book_branch_id, p.fiscal_year, e.posted_at DESC
    ON CONFLICT (book_branch_id, fiscal_year) DO NOTHING
  `);

  await knex.raw(`
    INSERT INTO ${APP_SCHEMA}.acc_fiscal_year_close_events
      (close_id, event_type, actor_id, note)
    SELECT c.id, 'legacy_imported', c.approved_by,
           'Closed with the one-step close before the approval flow existed'
      FROM ${APP_SCHEMA}.acc_fiscal_year_closes c
     WHERE c.closing_entry_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `DROP TRIGGER IF EXISTS trg_acc_fiscal_year_close_events_guard ON ${APP_SCHEMA}.acc_fiscal_year_close_events`,
  );
  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.acc_fiscal_year_close_events_guard()`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_fiscal_year_close_events');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_fiscal_year_closes');
}

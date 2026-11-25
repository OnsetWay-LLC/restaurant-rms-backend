import type { Knex } from 'knex';

const S = 'app';

/*
 * W1_BANKING (2026-11-04) - bank accounts, gateway mapping, cash deposits,
 * statement import, auto-matching, unmatched items, reconciliation reports
 * (FR-BNK-001/002/003/005/006/007/008, FR-ACC-020) and issued cheques
 * (FR-CHQ-001/002/003/008).
 *
 * No new accounting mapping key: the fee / interest / cheques-payable
 * accounts are chosen per bank account (bnk_bank_accounts) and validated
 * when they are used.
 *
 * FR-ACC-020 / BR-ACC-20: a trigger on acc_journal_lines (insert) and
 * acc_journal_entries (posted -> reversed) refuses any movement dated on or
 * before bnk_bank_accounts.reconciled_through on the bank's GL account.
 * The date moves only by approving / reopening a reconciliation report.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE SEQUENCE IF NOT EXISTS ${S}.bnk_deposit_number_seq START 1;
    CREATE SEQUENCE IF NOT EXISTS ${S}.bnk_recon_number_seq START 1;

    CREATE TABLE ${S}.bnk_bank_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      bank_name varchar(150) NOT NULL,
      account_name varchar(150) NULL,
      account_number varchar(60) NOT NULL,
      iban varchar(40) NULL,
      swift_bic varchar(11) NULL,
      currency_code varchar(3) NOT NULL,
      gl_account_id uuid NOT NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      fee_account_id uuid NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      interest_account_id uuid NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      cheques_payable_account_id uuid NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      is_active boolean NOT NULL DEFAULT true,
      reconciled_through date NULL,
      deactivated_at timestamptz NULL,
      deactivated_by uuid NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL
    );
    CREATE UNIQUE INDEX uq_bnk_bank_accounts_number
      ON ${S}.bnk_bank_accounts (lower(bank_name), account_number);
    CREATE UNIQUE INDEX uq_bnk_bank_accounts_gl_active
      ON ${S}.bnk_bank_accounts (gl_account_id) WHERE is_active;
    CREATE INDEX ix_bnk_bank_accounts_gl ON ${S}.bnk_bank_accounts (gl_account_id);

    CREATE TABLE ${S}.bnk_gateway_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      gateway_code varchar(40) NOT NULL,
      name varchar(150) NOT NULL,
      payment_method_code varchar(40) NULL,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      statement_keyword varchar(100) NULL,
      settlement_days smallint NOT NULL DEFAULT 3,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_bnk_gateway_days CHECK (settlement_days BETWEEN 0 AND 30)
    );
    CREATE UNIQUE INDEX uq_bnk_gateway_active
      ON ${S}.bnk_gateway_accounts (gateway_code) WHERE is_active;

    CREATE TABLE ${S}.bnk_cash_deposits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      deposit_number varchar(30) NOT NULL UNIQUE,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      deposit_date date NOT NULL,
      source_type varchar(20) NOT NULL,
      source_account_id uuid NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      receipt_no varchar(60) NOT NULL,
      notes varchar(500) NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      journal_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      void_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      idempotency_key varchar(100) NOT NULL UNIQUE,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      void_requested_by uuid NULL,
      void_requested_at timestamptz NULL,
      void_reason varchar(500) NULL,
      voided_by uuid NULL,
      voided_at timestamptz NULL,
      CONSTRAINT ck_bnk_deposit_status CHECK (status IN ('draft','posted','voided')),
      CONSTRAINT ck_bnk_deposit_source CHECK (source_type IN ('cash_session','treasury')),
      CONSTRAINT ck_bnk_deposit_amount CHECK (amount > 0),
      CONSTRAINT ck_bnk_deposit_treasury CHECK (
        (source_type = 'treasury') = (source_account_id IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX uq_bnk_deposit_receipt
      ON ${S}.bnk_cash_deposits (bank_account_id, receipt_no) WHERE status <> 'voided';
    CREATE INDEX ix_bnk_deposit_bank ON ${S}.bnk_cash_deposits (bank_account_id, deposit_date);

    CREATE TABLE ${S}.bnk_deposit_sources (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      deposit_id uuid NOT NULL REFERENCES ${S}.bnk_cash_deposits(id) ON DELETE RESTRICT,
      cash_session_id uuid NOT NULL REFERENCES ${S}.ses_cash_sessions(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      CONSTRAINT ck_bnk_deposit_source_amount CHECK (amount > 0),
      CONSTRAINT uq_bnk_deposit_source UNIQUE (deposit_id, cash_session_id)
    );
    CREATE INDEX ix_bnk_deposit_sources_session ON ${S}.bnk_deposit_sources (cash_session_id);

    CREATE TABLE ${S}.bnk_statement_imports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      file_name varchar(255) NOT NULL,
      file_format varchar(10) NOT NULL,
      file_hash varchar(64) NOT NULL,
      period_start date NOT NULL,
      period_end date NOT NULL,
      opening_balance numeric(18,4) NULL,
      closing_balance numeric(18,4) NULL,
      line_count integer NOT NULL,
      status varchar(30) NOT NULL,
      warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
      source varchar(20) NOT NULL DEFAULT 'upload',
      imported_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      voided_at timestamptz NULL,
      voided_by uuid NULL,
      CONSTRAINT ck_bnk_import_format CHECK (file_format IN ('csv','mt940')),
      CONSTRAINT ck_bnk_import_status CHECK (status IN ('completed','completed_with_warnings')),
      CONSTRAINT ck_bnk_import_period CHECK (period_end >= period_start)
    );
    CREATE INDEX ix_bnk_import_bank ON ${S}.bnk_statement_imports (bank_account_id, period_start, period_end);

    CREATE TABLE ${S}.bnk_statement_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      import_id uuid NOT NULL REFERENCES ${S}.bnk_statement_imports(id) ON DELETE RESTRICT,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      line_no integer NOT NULL,
      txn_date date NOT NULL,
      value_date date NULL,
      description varchar(500) NULL,
      reference varchar(120) NULL,
      amount numeric(18,4) NOT NULL,
      running_balance numeric(18,4) NULL,
      match_status varchar(20) NOT NULL DEFAULT 'unmatched',
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_bnk_line_status CHECK (
        match_status IN ('unmatched','matched','partially_matched')
      ),
      CONSTRAINT ck_bnk_line_amount CHECK (amount <> 0),
      CONSTRAINT uq_bnk_line_no UNIQUE (import_id, line_no)
    );
    CREATE INDEX ix_bnk_line_bank_date ON ${S}.bnk_statement_lines (bank_account_id, txn_date);
    CREATE INDEX ix_bnk_line_status ON ${S}.bnk_statement_lines (bank_account_id, match_status);

    CREATE TABLE ${S}.bnk_reconciliation_matches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      statement_line_id uuid NOT NULL REFERENCES ${S}.bnk_statement_lines(id) ON DELETE RESTRICT,
      journal_line_id uuid NOT NULL REFERENCES ${S}.acc_journal_lines(id) ON DELETE RESTRICT,
      match_method varchar(20) NOT NULL,
      confidence_score smallint NOT NULL,
      status varchar(20) NOT NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      confirmed_by uuid NULL,
      confirmed_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(500) NULL,
      CONSTRAINT ck_bnk_match_method CHECK (
        match_method IN ('auto_exact','auto_fuzzy','manual','adjustment')
      ),
      CONSTRAINT ck_bnk_match_status CHECK (status IN ('confirmed','suggested','cancelled')),
      CONSTRAINT ck_bnk_match_score CHECK (confidence_score BETWEEN 0 AND 100)
    );
    CREATE UNIQUE INDEX uq_bnk_match_line_live
      ON ${S}.bnk_reconciliation_matches (statement_line_id) WHERE status <> 'cancelled';
    CREATE UNIQUE INDEX uq_bnk_match_journal_live
      ON ${S}.bnk_reconciliation_matches (journal_line_id) WHERE status <> 'cancelled';

    CREATE TABLE ${S}.bnk_unmatched_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      statement_line_id uuid NOT NULL UNIQUE REFERENCES ${S}.bnk_statement_lines(id) ON DELETE RESTRICT,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      item_type varchar(30) NOT NULL,
      counter_account_id uuid NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      resolution_status varchar(20) NOT NULL DEFAULT 'pending',
      notes varchar(500) NULL,
      post_idempotency_key varchar(100) NULL UNIQUE,
      journal_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      classified_by uuid NULL,
      classified_at timestamptz NOT NULL DEFAULT now(),
      post_requested_by uuid NULL,
      post_requested_at timestamptz NULL,
      resolved_by uuid NULL,
      resolved_at timestamptz NULL,
      CONSTRAINT ck_bnk_unmatched_type CHECK (
        item_type IN ('bank_fee','interest','unidentified_deposit','timing_difference','error')
      ),
      CONSTRAINT ck_bnk_unmatched_status CHECK (
        resolution_status IN ('pending','posting_requested','resolved')
      )
    );

    CREATE TABLE ${S}.bnk_reconciliation_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      report_number varchar(30) NOT NULL UNIQUE,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      period_start date NOT NULL,
      period_end date NOT NULL,
      statement_ending_balance numeric(18,4) NOT NULL,
      book_ending_balance numeric(18,4) NOT NULL,
      adjusted_bank_balance numeric(18,4) NOT NULL,
      adjusted_book_balance numeric(18,4) NOT NULL,
      variance_amount numeric(18,4) NOT NULL,
      items jsonb NOT NULL DEFAULT '{}'::jsonb,
      status varchar(20) NOT NULL DEFAULT 'draft',
      generated_by uuid NULL,
      generated_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      reopened_by uuid NULL,
      reopened_at timestamptz NULL,
      reopen_reason varchar(500) NULL,
      CONSTRAINT ck_bnk_recon_status CHECK (
        status IN ('draft','approved','superseded','reopened')
      ),
      CONSTRAINT ck_bnk_recon_period CHECK (period_end >= period_start)
    );
    CREATE UNIQUE INDEX uq_bnk_recon_approved
      ON ${S}.bnk_reconciliation_sessions (bank_account_id, period_end) WHERE status = 'approved';
    CREATE INDEX ix_bnk_recon_bank ON ${S}.bnk_reconciliation_sessions (bank_account_id, period_end);

    CREATE TABLE ${S}.bnk_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(40) NOT NULL,
      entity_id uuid NOT NULL,
      action varchar(50) NOT NULL,
      actor_user_id uuid NULL,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_bnk_events_entity ON ${S}.bnk_events (entity_type, entity_id, created_at);

    CREATE TABLE ${S}.chq_cheque_books (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      name varchar(120) NULL,
      series_start_no bigint NOT NULL,
      series_end_no bigint NOT NULL,
      current_no bigint NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'active',
      notes varchar(500) NULL,
      idempotency_key varchar(100) NOT NULL UNIQUE,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      cancelled_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(500) NULL,
      CONSTRAINT ck_chq_book_range CHECK (series_end_no > series_start_no AND series_start_no > 0),
      CONSTRAINT ck_chq_book_status CHECK (status IN ('active','exhausted','cancelled')),
      CONSTRAINT ck_chq_book_current CHECK (
        current_no >= series_start_no AND current_no <= series_end_no + 1
      )
    );
    CREATE INDEX ix_chq_book_bank ON ${S}.chq_cheque_books (bank_account_id, status);

    CREATE TABLE ${S}.chq_issued_cheques (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cheque_book_id uuid NOT NULL REFERENCES ${S}.chq_cheque_books(id) ON DELETE RESTRICT,
      bank_account_id uuid NOT NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      cheque_no bigint NOT NULL,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers(id) ON DELETE RESTRICT,
      payment_voucher_id uuid NOT NULL REFERENCES ${S}.acc_cash_vouchers(id) ON DELETE RESTRICT,
      invoice_id uuid NULL,
      amount numeric(18,4) NOT NULL,
      currency_code varchar(3) NOT NULL,
      issue_date date NOT NULL,
      due_date date NOT NULL,
      is_post_dated boolean NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'pending',
      issue_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      clear_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      cleared_on date NULL,
      cleared_at timestamptz NULL,
      cleared_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      stop_payment_reason varchar(500) NULL,
      stop_payment_bank_ref varchar(100) NULL,
      stopped_at timestamptz NULL,
      stopped_by uuid NULL,
      idempotency_key varchar(100) NOT NULL UNIQUE,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_chq_status CHECK (status IN ('pending','cleared','cancelled')),
      CONSTRAINT ck_chq_amount CHECK (amount > 0),
      CONSTRAINT ck_chq_due CHECK (due_date >= issue_date),
      CONSTRAINT uq_chq_book_no UNIQUE (cheque_book_id, cheque_no)
    );
    CREATE INDEX ix_chq_supplier ON ${S}.chq_issued_cheques (supplier_id, status);
    CREATE INDEX ix_chq_voucher ON ${S}.chq_issued_cheques (payment_voucher_id);
    CREATE INDEX ix_chq_due ON ${S}.chq_issued_cheques (due_date) WHERE status = 'pending';

    CREATE TABLE ${S}.chq_cheque_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cheque_id uuid NOT NULL REFERENCES ${S}.chq_issued_cheques(id) ON DELETE RESTRICT,
      from_status varchar(20) NULL,
      to_status varchar(20) NOT NULL,
      event varchar(40) NOT NULL,
      note varchar(500) NULL,
      journal_entry_id uuid NULL,
      actor_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_chq_history_cheque ON ${S}.chq_cheque_history (cheque_id, created_at);
  `);

  /*
   * FR-ACC-020 / BR-ACC-20 - reconciled range lock.
   */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${S}.bnk_guard_reconciled_line() RETURNS trigger AS $fn$
    DECLARE
      v_locked date;
      v_date date;
      v_type text;
    BEGIN
      SELECT max(reconciled_through) INTO v_locked
        FROM ${S}.bnk_bank_accounts
       WHERE gl_account_id = NEW.account_id AND reconciled_through IS NOT NULL;

      IF v_locked IS NULL THEN
        RETURN NEW;
      END IF;

      SELECT entry_date, entry_type INTO v_date, v_type
        FROM ${S}.acc_journal_entries WHERE id = NEW.entry_id;

      IF v_type IN ('opening', 'closing') THEN
        RETURN NEW;
      END IF;

      IF v_date <= v_locked THEN
        RAISE EXCEPTION 'BNK_RECONCILED_RANGE_LOCKED: the bank account is reconciled up to %, reopen the reconciliation first', v_locked
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END
    $fn$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_bnk_guard_reconciled_line
      BEFORE INSERT ON ${S}.acc_journal_lines
      FOR EACH ROW EXECUTE FUNCTION ${S}.bnk_guard_reconciled_line();

    CREATE OR REPLACE FUNCTION ${S}.bnk_guard_reconciled_entry() RETURNS trigger AS $fn$
    DECLARE
      v_locked date;
    BEGIN
      IF OLD.entry_type IN ('opening', 'closing') THEN
        RETURN NEW;
      END IF;

      SELECT max(b.reconciled_through) INTO v_locked
        FROM ${S}.bnk_bank_accounts b
        JOIN ${S}.acc_journal_lines l ON l.account_id = b.gl_account_id
       WHERE l.entry_id = OLD.id AND b.reconciled_through IS NOT NULL;

      IF v_locked IS NOT NULL AND OLD.entry_date <= v_locked THEN
        RAISE EXCEPTION 'BNK_RECONCILED_RANGE_LOCKED: the entry is inside a reconciled bank range (up to %), reopen the reconciliation first', v_locked
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END
    $fn$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_bnk_guard_reconciled_entry
      BEFORE UPDATE OF status ON ${S}.acc_journal_entries
      FOR EACH ROW
      WHEN (OLD.status = 'posted' AND NEW.status = 'reversed')
      EXECUTE FUNCTION ${S}.bnk_guard_reconciled_entry();
  `);

  /* runtime role needs USAGE on the new sequences (same fix as 20261103130000) */
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT
               sn.nspname AS seq_schema,
               s.relname  AS seq_name,
               tp.grantee AS grantee
          FROM pg_class s
          JOIN pg_namespace sn ON sn.oid = s.relnamespace
          JOIN information_schema.table_privileges tp
            ON tp.table_schema = 'app'
           AND tp.table_name = 'bnk_cash_deposits'
           AND tp.privilege_type = 'INSERT'
         WHERE s.relkind = 'S'
           AND sn.nspname = 'app'
           AND s.relname IN ('bnk_deposit_number_seq', 'bnk_recon_number_seq')
           AND tp.grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO PUBLIC', r.seq_schema, r.seq_name);
        ELSE
          EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', r.seq_schema, r.seq_name, r.grantee);
        END IF;
      END LOOP;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_bnk_guard_reconciled_entry ON ${S}.acc_journal_entries;
    DROP TRIGGER IF EXISTS trg_bnk_guard_reconciled_line ON ${S}.acc_journal_lines;
    DROP FUNCTION IF EXISTS ${S}.bnk_guard_reconciled_entry();
    DROP FUNCTION IF EXISTS ${S}.bnk_guard_reconciled_line();
    DROP TABLE IF EXISTS ${S}.chq_cheque_history;
    DROP TABLE IF EXISTS ${S}.chq_issued_cheques;
    DROP TABLE IF EXISTS ${S}.chq_cheque_books;
    DROP TABLE IF EXISTS ${S}.bnk_events;
    DROP TABLE IF EXISTS ${S}.bnk_reconciliation_sessions;
    DROP TABLE IF EXISTS ${S}.bnk_unmatched_items;
    DROP TABLE IF EXISTS ${S}.bnk_reconciliation_matches;
    DROP TABLE IF EXISTS ${S}.bnk_statement_lines;
    DROP TABLE IF EXISTS ${S}.bnk_statement_imports;
    DROP TABLE IF EXISTS ${S}.bnk_deposit_sources;
    DROP TABLE IF EXISTS ${S}.bnk_cash_deposits;
    DROP TABLE IF EXISTS ${S}.bnk_gateway_accounts;
    DROP TABLE IF EXISTS ${S}.bnk_bank_accounts;
    DROP SEQUENCE IF EXISTS ${S}.bnk_recon_number_seq;
    DROP SEQUENCE IF EXISTS ${S}.bnk_deposit_number_seq;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * SES-1 (FR-SES-001..009) — work periods ("وردية"), cash sessions, cash
 * movements, blind counts, variances, X / Z report snapshots.
 *
 * - ses_shifts: one per terminal at a time (partial unique index), the
 *   time frame sales and cash are attributed to.
 * - ses_cash_sessions: the drawer; one open per terminal. Status:
 *   open → closed | variance_flagged → reconciled.
 * - ses_cash_movements: cash_in / cash_out; never deleted (voided).
 * - ses_blind_counts: one confirmed count per session.
 * - ses_variances: expected vs counted, approval of a flagged variance.
 * - ses_variance_policies: per-branch thresholds (defaults live in code).
 * - ses_report_snapshots + ses_branch_counters: the official, gap-free
 *   Z sequence per branch (row lock on the counter).
 * - pos_idempotency_keys: Idempotency-Key replay for POS writes.
 * - ses_audit_events: append-only trail.
 * Money is NUMERIC(18,4).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.ses_shifts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'open',
      opened_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      opened_at timestamptz NOT NULL DEFAULT now(),
      closed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      closed_at timestamptz NULL,
      client_generated_id varchar(64) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_ses_shifts_status CHECK (status IN ('open','closed')),
      CONSTRAINT ck_ses_shifts_closed CHECK (
        (status = 'closed') = (closed_at IS NOT NULL AND closed_by IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX ux_ses_shifts_terminal_open
      ON ${APP}.ses_shifts (terminal_id) WHERE status = 'open';
    CREATE UNIQUE INDEX ux_ses_shifts_client_id
      ON ${APP}.ses_shifts (terminal_id, client_generated_id) WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_ses_shifts_branch_date ON ${APP}.ses_shifts (branch_id, business_date, status);

    CREATE TABLE ${APP}.ses_cash_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      cashier_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      opening_float numeric(18,4) NOT NULL,
      currency_code varchar(3) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'open',
      opened_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz NULL,
      client_generated_id varchar(64) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_ses_cash_sessions_float CHECK (opening_float >= 0),
      CONSTRAINT ck_ses_cash_sessions_status CHECK (
        status IN ('open','closed','variance_flagged','reconciled')
      )
    );
    CREATE UNIQUE INDEX ux_ses_cash_sessions_terminal_open
      ON ${APP}.ses_cash_sessions (terminal_id) WHERE status = 'open';
    CREATE UNIQUE INDEX ux_ses_cash_sessions_client_id
      ON ${APP}.ses_cash_sessions (terminal_id, client_generated_id) WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_ses_cash_sessions_shift ON ${APP}.ses_cash_sessions (shift_id, status);

    CREATE TABLE ${APP}.ses_cash_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cash_session_id uuid NOT NULL REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      movement_type varchar(10) NOT NULL,
      amount numeric(18,4) NOT NULL,
      reason_code varchar(30) NOT NULL,
      reason_note text NULL,
      status varchar(20) NOT NULL,
      flagged_for_review boolean NOT NULL DEFAULT false,
      performed_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      performed_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_at timestamptz NULL,
      rejection_reason text NULL,
      voided_at timestamptz NULL,
      client_generated_id varchar(64) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_cash_movements_type CHECK (movement_type IN ('cash_in','cash_out')),
      CONSTRAINT ck_ses_cash_movements_amount CHECK (amount > 0),
      CONSTRAINT ck_ses_cash_movements_status CHECK (
        status IN ('applied','pending_approval','rejected')
      ),
      CONSTRAINT ck_ses_cash_movements_other_note CHECK (
        reason_code <> 'other' OR length(btrim(coalesce(reason_note, ''))) > 0
      )
    );
    CREATE UNIQUE INDEX ux_ses_cash_movements_client_id
      ON ${APP}.ses_cash_movements (cash_session_id, client_generated_id) WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_ses_cash_movements_session ON ${APP}.ses_cash_movements (cash_session_id, status);

    CREATE TABLE ${APP}.ses_blind_counts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cash_session_id uuid NOT NULL UNIQUE REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      denomination_breakdown jsonb NOT NULL,
      counted_total numeric(18,4) NOT NULL,
      is_blind boolean NOT NULL DEFAULT true,
      counted_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      counted_at timestamptz NOT NULL DEFAULT now(),
      client_generated_id varchar(64) NULL,
      CONSTRAINT ck_ses_blind_counts_total CHECK (counted_total >= 0)
    );

    CREATE TABLE ${APP}.ses_variances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cash_session_id uuid NOT NULL UNIQUE REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      expected_amount numeric(18,4) NOT NULL,
      counted_amount numeric(18,4) NOT NULL,
      variance_amount numeric(18,4) NOT NULL,
      threshold_amount numeric(18,4) NOT NULL,
      variance_status varchar(20) NOT NULL,
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_at timestamptz NULL,
      resolution_note text NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_variances_status CHECK (
        variance_status IN ('within_tolerance','flagged','approved')
      ),
      CONSTRAINT ck_ses_variances_approved CHECK (
        variance_status <> 'approved'
        OR (approved_by IS NOT NULL AND approved_at IS NOT NULL
            AND length(btrim(coalesce(resolution_note, ''))) > 0)
      )
    );

    CREATE TABLE ${APP}.ses_variance_policies (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      threshold_amount numeric(18,4) NOT NULL,
      payout_approval_threshold numeric(18,4) NOT NULL,
      large_cash_in_threshold numeric(18,4) NOT NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_variance_policies_values CHECK (
        threshold_amount >= 0 AND payout_approval_threshold >= 0 AND large_cash_in_threshold >= 0
      )
    );

    CREATE TABLE ${APP}.ses_branch_counters (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      last_z_no integer NOT NULL DEFAULT 0
    );

    CREATE TABLE ${APP}.ses_report_snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      report_type varchar(1) NOT NULL,
      sequence_no integer NULL,
      payload jsonb NOT NULL,
      generated_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      generated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_report_snapshots_type CHECK (report_type IN ('x','z')),
      CONSTRAINT ck_ses_report_snapshots_seq CHECK (
        (report_type = 'z') = (sequence_no IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX ux_ses_report_z_shift
      ON ${APP}.ses_report_snapshots (shift_id) WHERE report_type = 'z';
    CREATE UNIQUE INDEX ux_ses_report_z_seq
      ON ${APP}.ses_report_snapshots (branch_id, sequence_no) WHERE report_type = 'z';

    CREATE TABLE ${APP}.pos_idempotency_keys (
      key_hash varchar(64) PRIMARY KEY,
      scope varchar(100) NOT NULL,
      request_hash varchar(64) NOT NULL,
      response jsonb NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${APP}.ses_audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL,
      entity_type varchar(40) NOT NULL,
      entity_id uuid NULL,
      event_type varchar(60) NOT NULL,
      details jsonb NULL,
      actor_user_id uuid NULL,
      ip_address varchar(45) NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_ses_audit_entity ON ${APP}.ses_audit_events (entity_type, entity_id, created_at);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.ses_audit_events;
    DROP TABLE IF EXISTS ${APP}.pos_idempotency_keys;
    DROP TABLE IF EXISTS ${APP}.ses_report_snapshots;
    DROP TABLE IF EXISTS ${APP}.ses_branch_counters;
    DROP TABLE IF EXISTS ${APP}.ses_variance_policies;
    DROP TABLE IF EXISTS ${APP}.ses_variances;
    DROP TABLE IF EXISTS ${APP}.ses_blind_counts;
    DROP TABLE IF EXISTS ${APP}.ses_cash_movements;
    DROP TABLE IF EXISTS ${APP}.ses_cash_sessions;
    DROP TABLE IF EXISTS ${APP}.ses_shifts;
  `);
}

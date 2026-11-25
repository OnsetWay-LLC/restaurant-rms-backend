import type { Knex } from 'knex';

const APP = 'app';

/*
 * SES-2 — End of Day (FR-SES-010) and cash handover to the treasury
 * (FR-SES-015).
 *
 * - ses_business_days: one closed row per (branch, business_date); after it
 *   exists no work period can be opened on that date.
 * - ses_cash_handovers: cash given to the treasurer, from ONE closed cash
 *   session or from a whole closed business day (never both). The bank
 *   deposit reference (BNK) is a plain uuid until the BNK module exists.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.ses_business_days (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'closed',
      total_shifts_included integer NOT NULL DEFAULT 0,
      total_net_sales numeric(18,4) NOT NULL DEFAULT 0,
      total_approved_variance numeric(18,4) NOT NULL DEFAULT 0,
      late_close boolean NOT NULL DEFAULT false,
      closed_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      closed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_business_days_status CHECK (status IN ('closed')),
      CONSTRAINT ux_ses_business_days_branch_date UNIQUE (branch_id, business_date)
    );

    CREATE TABLE ${APP}.ses_cash_handovers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      cash_session_id uuid NULL REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      business_day_id uuid NULL REFERENCES ${APP}.ses_business_days(id) ON DELETE RESTRICT,
      handed_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      received_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      counted_amount numeric(18,4) NOT NULL,
      amount numeric(18,4) NOT NULL,
      difference_reason text NULL,
      currency_code varchar(3) NOT NULL,
      handover_at timestamptz NOT NULL DEFAULT now(),
      status varchar(20) NOT NULL DEFAULT 'pending_deposit',
      bank_deposit_id uuid NULL,
      deposited_at timestamptz NULL,
      deposit_linked_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ses_handovers_source CHECK (
        (cash_session_id IS NOT NULL) <> (business_day_id IS NOT NULL)
      ),
      CONSTRAINT ck_ses_handovers_amount CHECK (amount >= 0),
      CONSTRAINT ck_ses_handovers_status CHECK (status IN ('pending_deposit','deposited')),
      CONSTRAINT ck_ses_handovers_reason CHECK (
        amount = counted_amount OR length(btrim(coalesce(difference_reason, ''))) > 0
      ),
      CONSTRAINT ck_ses_handovers_deposit CHECK (
        (status = 'deposited') = (bank_deposit_id IS NOT NULL)
      ),
      CONSTRAINT ck_ses_handovers_users CHECK (handed_by <> received_by)
    );
    CREATE UNIQUE INDEX ux_ses_handovers_session
      ON ${APP}.ses_cash_handovers (cash_session_id) WHERE cash_session_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_ses_handovers_day
      ON ${APP}.ses_cash_handovers (business_day_id) WHERE business_day_id IS NOT NULL;
    CREATE INDEX ix_ses_handovers_branch_status
      ON ${APP}.ses_cash_handovers (branch_id, status, handover_at);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.ses_cash_handovers;
    DROP TABLE IF EXISTS ${APP}.ses_business_days;
  `);
}

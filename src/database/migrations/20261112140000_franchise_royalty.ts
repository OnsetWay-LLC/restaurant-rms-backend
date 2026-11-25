import type { Knex } from 'knex';

const APP = 'app';

/*
 * FRN (2026-11-12): franchise royalty. A franchise branch pays the mother a
 * percentage of its net sales. The owner sets the % per branch (with an
 * effective date), the system calculates a run per branch and month, and a
 * posted run is one journal entry in the mother book:
 *   debit  receivable (due from the franchisee)   credit  royalty revenue
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.frn_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      royalty_revenue_account_id uuid NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      receivable_account_id uuid NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_frn_settings_single CHECK (id = 1)
    );
    INSERT INTO ${APP}.frn_settings (id) VALUES (1);

    CREATE TABLE ${APP}.frn_branch_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      rate_percent numeric(7,4) NOT NULL,
      effective_from date NOT NULL,
      reason varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT ck_frn_rate_range CHECK (rate_percent >= 0 AND rate_percent <= 100),
      CONSTRAINT ux_frn_rate_branch_date UNIQUE (branch_id, effective_from)
    );

    CREATE TABLE ${APP}.frn_royalty_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      run_no varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      period_month date NOT NULL,
      currency_code varchar(3) NOT NULL,
      rate_percent numeric(7,4) NOT NULL,
      pos_net numeric(18,4) NOT NULL DEFAULT 0,
      sales_net numeric(18,4) NOT NULL DEFAULT 0,
      net_sales numeric(18,4) NOT NULL DEFAULT 0,
      fee_amount numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(12) NOT NULL DEFAULT 'draft',
      journal_entry_id uuid NULL,
      reversal_entry_id uuid NULL,
      reverse_reason varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      reversed_at timestamptz NULL,
      reversed_by uuid NULL,
      CONSTRAINT ck_frn_run_status CHECK (status IN ('draft','posted','reversed')),
      CONSTRAINT ck_frn_run_month CHECK (period_month = date_trunc('month', period_month)::date)
    );
    CREATE UNIQUE INDEX ux_frn_run_active
      ON ${APP}.frn_royalty_runs (branch_id, period_month) WHERE status <> 'reversed';
    CREATE INDEX ix_frn_run_month ON ${APP}.frn_royalty_runs (period_month DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.frn_royalty_runs;
    DROP TABLE IF EXISTS ${APP}.frn_branch_rates;
    DROP TABLE IF EXISTS ${APP}.frn_settings;
  `);
}

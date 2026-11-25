import type { Knex } from 'knex';

const APP = 'app';

/*
 * CRM completion (team-lead answers 2026-11-01, "nothing is postponed"):
 * settings, addresses, internal notes, occasions, the wallet (append-only
 * ledger + per-branch funding), data-subject requests, manual segments,
 * health columns, customer merge, and the wallet payment breakdown on POS
 * payments.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.crm_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      retention_months integer NOT NULL DEFAULT 36,
      auto_anonymize boolean NOT NULL DEFAULT false,
      consent_version varchar(20) NOT NULL DEFAULT 'v1',
      consent_text text NOT NULL DEFAULT 'I agree that my name, phone number and dining preferences (including food allergies) are stored and used to serve me, and I can ask to see, correct or erase them at any time.',
      health_active_days integer NOT NULL DEFAULT 30,
      health_regular_days integer NOT NULL DEFAULT 60,
      health_at_risk_days integer NOT NULL DEFAULT 90,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_crm_settings_single CHECK (id = 1),
      CONSTRAINT ck_crm_settings_retention CHECK (retention_months BETWEEN 1 AND 240),
      CONSTRAINT ck_crm_settings_health CHECK (
        health_active_days > 0
        AND health_regular_days > health_active_days
        AND health_at_risk_days > health_regular_days
      )
    );
    INSERT INTO ${APP}.crm_settings (id) VALUES (1);

    ALTER TABLE ${APP}.crm_customers
      ADD COLUMN merged_into uuid REFERENCES ${APP}.crm_customers(id),
      ADD COLUMN merged_at timestamptz,
      ADD COLUMN churn_risk_score smallint,
      ADD COLUMN health_orders_90d integer NOT NULL DEFAULT 0,
      ADD COLUMN health_spend_90d numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN health_calculated_at timestamptz,
      ADD COLUMN sal_customer_id uuid;
    ALTER TABLE ${APP}.crm_customers
      DROP CONSTRAINT ck_crm_customers_segment,
      ADD CONSTRAINT ck_crm_customers_segment
        CHECK (segment_code IN ('new','active','regular','at_risk','churned')),
      ADD CONSTRAINT ck_crm_customers_churn
        CHECK (churn_risk_score IS NULL OR churn_risk_score BETWEEN 0 AND 100),
      ADD CONSTRAINT ck_crm_customers_merge
        CHECK (merged_into IS NULL OR merged_into <> id);
    DROP INDEX ${APP}.ux_crm_customers_phone;
    CREATE UNIQUE INDEX ux_crm_customers_phone
      ON ${APP}.crm_customers (phone)
      WHERE anonymized_at IS NULL AND merged_into IS NULL;
    CREATE INDEX ix_crm_customers_last_order ON ${APP}.crm_customers (last_order_at);

    CREATE TABLE ${APP}.crm_customer_addresses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      label varchar(30) NOT NULL DEFAULT 'home',
      line1 varchar(200) NOT NULL,
      line2 varchar(200),
      city varchar(100),
      area varchar(100),
      building varchar(100),
      notes varchar(300),
      latitude numeric(10,7),
      longitude numeric(10,7),
      is_default boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      CONSTRAINT ck_crm_addr_lat CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
      CONSTRAINT ck_crm_addr_lng CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
    );
    CREATE INDEX ix_crm_addr_customer ON ${APP}.crm_customer_addresses (customer_id);
    CREATE UNIQUE INDEX ux_crm_addr_default
      ON ${APP}.crm_customer_addresses (customer_id) WHERE is_default;

    CREATE TABLE ${APP}.crm_customer_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      body varchar(1000) NOT NULL,
      visibility varchar(10) NOT NULL DEFAULT 'all',
      is_pinned boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid NOT NULL,
      CONSTRAINT ck_crm_notes_visibility CHECK (visibility IN ('all','managers'))
    );
    CREATE INDEX ix_crm_notes_customer
      ON ${APP}.crm_customer_notes (customer_id, is_pinned DESC, created_at DESC);

    CREATE TABLE ${APP}.crm_customer_occasions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      occasion_type varchar(20) NOT NULL,
      label varchar(100),
      month smallint NOT NULL,
      day smallint NOT NULL,
      year smallint,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      CONSTRAINT ck_crm_occ_type CHECK (occasion_type IN ('birthday','anniversary','other')),
      CONSTRAINT ck_crm_occ_month CHECK (month BETWEEN 1 AND 12),
      CONSTRAINT ck_crm_occ_day CHECK (day BETWEEN 1 AND 31),
      CONSTRAINT ck_crm_occ_year CHECK (year IS NULL OR year BETWEEN 1900 AND 2200)
    );
    CREATE INDEX ix_crm_occ_customer ON ${APP}.crm_customer_occasions (customer_id);
    CREATE INDEX ix_crm_occ_date ON ${APP}.crm_customer_occasions (month, day);

    CREATE TABLE ${APP}.crm_wallets (
      customer_id uuid PRIMARY KEY REFERENCES ${APP}.crm_customers(id),
      balance numeric(18,4) NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_crm_wallet_balance CHECK (balance >= 0)
    );

    /* which branch's books hold the liability for the stored value */
    CREATE TABLE ${APP}.crm_wallet_funding (
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      balance numeric(18,4) NOT NULL DEFAULT 0,
      PRIMARY KEY (customer_id, branch_id),
      CONSTRAINT ck_crm_wallet_funding CHECK (balance >= 0)
    );

    CREATE TABLE ${APP}.crm_wallet_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      tx_type varchar(12) NOT NULL,
      amount numeric(18,4) NOT NULL,
      balance_after numeric(18,4) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      method varchar(20),
      funding jsonb,
      reference_type varchar(30),
      reference_id uuid,
      idempotency_key varchar(100) NOT NULL,
      reason text,
      journal_entry_id uuid,
      cash_session_id uuid,
      reverses_id uuid REFERENCES ${APP}.crm_wallet_transactions(id),
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_crm_wtx_type CHECK (
        tx_type IN ('topup','spend','refund','adjust_in','adjust_out','reversal')
      ),
      CONSTRAINT ck_crm_wtx_amount CHECK (amount <> 0),
      CONSTRAINT ux_crm_wtx_idem UNIQUE (idempotency_key)
    );
    CREATE INDEX ix_crm_wtx_customer
      ON ${APP}.crm_wallet_transactions (customer_id, created_at DESC);
    CREATE INDEX ix_crm_wtx_session
      ON ${APP}.crm_wallet_transactions (cash_session_id, method);

    /* the ledger never changes: a correction is a new transaction */
    CREATE FUNCTION ${APP}.crm_wallet_tx_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'crm_wallet_transactions is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_crm_wallet_tx_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.crm_wallet_transactions
      FOR EACH ROW EXECUTE FUNCTION ${APP}.crm_wallet_tx_immutable();

    ALTER TABLE ${APP}.pos_payments ADD COLUMN wallet_funding jsonb;
    ALTER TABLE ${APP}.pos_refunds DROP CONSTRAINT ck_pos_refunds_method;
    ALTER TABLE ${APP}.pos_refunds ADD CONSTRAINT ck_pos_refunds_method
      CHECK (method IN ('cash','card','wallet','bank_transfer','on_account','credit'));

    CREATE TABLE ${APP}.crm_dsar_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      request_type varchar(12) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'open',
      requested_via varchar(20) NOT NULL DEFAULT 'staff',
      details text,
      requested_at timestamptz NOT NULL DEFAULT now(),
      due_at timestamptz NOT NULL,
      handled_by uuid,
      completed_at timestamptz,
      rejection_reason text,
      result jsonb,
      created_by uuid,
      CONSTRAINT ck_crm_dsar_type CHECK (
        request_type IN ('access','rectify','erase','portability')
      ),
      CONSTRAINT ck_crm_dsar_status CHECK (
        status IN ('open','in_progress','completed','rejected')
      )
    );
    CREATE INDEX ix_crm_dsar_status ON ${APP}.crm_dsar_requests (status, due_at);
    CREATE INDEX ix_crm_dsar_customer ON ${APP}.crm_dsar_requests (customer_id);

    CREATE TABLE ${APP}.crm_segments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(100) NOT NULL,
      description varchar(300),
      rules jsonb NOT NULL DEFAULT '{}'::jsonb,
      is_active boolean NOT NULL DEFAULT true,
      last_count integer,
      last_count_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid
    );
    CREATE UNIQUE INDEX ux_crm_segments_name ON ${APP}.crm_segments (lower(name));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.crm_segments;
    DROP TABLE IF EXISTS ${APP}.crm_dsar_requests;
    ALTER TABLE ${APP}.pos_payments DROP COLUMN IF EXISTS wallet_funding;
    ALTER TABLE ${APP}.pos_refunds DROP CONSTRAINT IF EXISTS ck_pos_refunds_method;
    ALTER TABLE ${APP}.pos_refunds ADD CONSTRAINT ck_pos_refunds_method
      CHECK (method IN ('cash','card','wallet','bank_transfer','on_account'));
    DROP TRIGGER IF EXISTS trg_crm_wallet_tx_immutable ON ${APP}.crm_wallet_transactions;
    DROP TABLE IF EXISTS ${APP}.crm_wallet_transactions;
    DROP FUNCTION IF EXISTS ${APP}.crm_wallet_tx_immutable();
    DROP TABLE IF EXISTS ${APP}.crm_wallet_funding;
    DROP TABLE IF EXISTS ${APP}.crm_wallets;
    DROP TABLE IF EXISTS ${APP}.crm_customer_occasions;
    DROP TABLE IF EXISTS ${APP}.crm_customer_notes;
    DROP TABLE IF EXISTS ${APP}.crm_customer_addresses;
    DROP INDEX IF EXISTS ${APP}.ux_crm_customers_phone;
    UPDATE ${APP}.crm_customers SET segment_code = 'regular' WHERE segment_code = 'active';
    ALTER TABLE ${APP}.crm_customers
      DROP CONSTRAINT IF EXISTS ck_crm_customers_segment,
      DROP CONSTRAINT IF EXISTS ck_crm_customers_churn,
      DROP CONSTRAINT IF EXISTS ck_crm_customers_merge,
      DROP COLUMN IF EXISTS merged_into, DROP COLUMN IF EXISTS merged_at,
      DROP COLUMN IF EXISTS churn_risk_score, DROP COLUMN IF EXISTS health_orders_90d,
      DROP COLUMN IF EXISTS health_spend_90d, DROP COLUMN IF EXISTS health_calculated_at,
      DROP COLUMN IF EXISTS sal_customer_id,
      ADD CONSTRAINT ck_crm_customers_segment
        CHECK (segment_code IN ('new','regular','at_risk','churned'));
    CREATE UNIQUE INDEX ux_crm_customers_phone
      ON ${APP}.crm_customers (phone) WHERE anonymized_at IS NULL;
    DROP TABLE IF EXISTS ${APP}.crm_settings;
  `);
}

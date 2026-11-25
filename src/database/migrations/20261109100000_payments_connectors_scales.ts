import type { Knex } from 'knex';

const APP = 'app';

/*
 * N1_PAY (SRS FR-PAY-001/002/003/011/012/013/014/015/017/018/019):
 *  - pay_provider_configs      one row per provider (optionally per branch); keys encrypted
 *  - pay_intents               every online / card payment attempt (PaymentIntent mirror)
 *  - pay_refunds               refunds sent to the provider
 *  - pay_events                webhook inbox (unique per provider event id = idempotent)
 *  - pay_disputes              chargebacks received by webhook
 *  - pay_fee_schedules         estimated fee % + fixed per provider / method
 *  - pay_reconciliations(+lines) provider statement vs local records (exact id match only)
 *  - cnx_connectors / cnx_endpoints / cnx_request_log   generic HTTP connector framework
 *  - scl_scales / scl_readings / scl_commands / scl_item_weigh_config   weighing scales
 *
 * No sequences are created (uuid keys), so no sequence grants are needed.
 * pos_payments is NOT altered: a card payment is linked through
 * pay_intents.pos_payment_id (see payments/NOTES.md).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.pay_provider_configs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_code varchar(30) NOT NULL,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      display_name varchar(100) NOT NULL,
      enabled boolean NOT NULL DEFAULT false,
      mode varchar(10) NOT NULL DEFAULT 'test',
      publishable_key varchar(200) NULL,
      credentials_enc text NULL,
      webhook_secret_enc text NULL,
      default_currency varchar(3) NULL,
      capture_method varchar(10) NOT NULL DEFAULT 'automatic',
      settings jsonb NOT NULL DEFAULT '{}'::jsonb,
      last_test_at timestamptz NULL,
      last_test_ok boolean NULL,
      last_test_message varchar(300) NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NULL,
      CONSTRAINT ck_pay_cfg_mode CHECK (mode IN ('test','live')),
      CONSTRAINT ck_pay_cfg_capture CHECK (capture_method IN ('automatic','manual'))
    );
    CREATE UNIQUE INDEX ux_pay_cfg_scope ON ${APP}.pay_provider_configs
      (provider_code, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid));

    CREATE TABLE ${APP}.pay_intents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      config_id uuid NOT NULL REFERENCES ${APP}.pay_provider_configs(id) ON DELETE RESTRICT,
      provider_code varchar(30) NOT NULL,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      source_type varchar(20) NOT NULL DEFAULT 'manual',
      source_id uuid NULL,
      terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      currency varchar(3) NOT NULL,
      capture_method varchar(10) NOT NULL DEFAULT 'automatic',
      status varchar(30) NOT NULL DEFAULT 'requires_payment_method',
      provider_intent_id varchar(100) NULL,
      idempotency_key varchar(100) NOT NULL,
      amount_captured numeric(18,4) NOT NULL DEFAULT 0,
      amount_refunded numeric(18,4) NOT NULL DEFAULT 0,
      fee_amount numeric(18,4) NULL,
      fee_estimated boolean NOT NULL DEFAULT false,
      card_brand varchar(30) NULL,
      card_last4 varchar(4) NULL,
      auth_code varchar(30) NULL,
      receipt_url varchar(500) NULL,
      last_error_code varchar(100) NULL,
      last_error_message varchar(500) NULL,
      pos_payment_id uuid NULL REFERENCES ${APP}.pos_payments(id) ON DELETE SET NULL,
      description varchar(250) NULL,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      authorized_at timestamptz NULL,
      captured_at timestamptz NULL,
      canceled_at timestamptz NULL,
      CONSTRAINT ck_pay_intents_source CHECK (source_type IN ('pos_order','drc_order','manual')),
      CONSTRAINT ck_pay_intents_amount CHECK (amount > 0),
      CONSTRAINT ck_pay_intents_capture CHECK (capture_method IN ('automatic','manual')),
      CONSTRAINT ck_pay_intents_status CHECK (status IN (
        'requires_payment_method','requires_confirmation','requires_action',
        'processing','authorized','succeeded','canceled','failed'
      )),
      CONSTRAINT ck_pay_intents_amounts CHECK (amount_captured >= 0 AND amount_refunded >= 0)
    );
    CREATE UNIQUE INDEX ux_pay_intents_key ON ${APP}.pay_intents (config_id, idempotency_key);
    CREATE UNIQUE INDEX ux_pay_intents_provider_id ON ${APP}.pay_intents (provider_code, provider_intent_id)
      WHERE provider_intent_id IS NOT NULL;
    CREATE INDEX ix_pay_intents_source ON ${APP}.pay_intents (source_type, source_id);
    CREATE INDEX ix_pay_intents_branch ON ${APP}.pay_intents (branch_id, status, created_at DESC);
    CREATE INDEX ix_pay_intents_captured ON ${APP}.pay_intents (captured_at) WHERE captured_at IS NOT NULL;

    CREATE TABLE ${APP}.pay_refunds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      intent_id uuid NOT NULL REFERENCES ${APP}.pay_intents(id) ON DELETE RESTRICT,
      provider_refund_id varchar(100) NULL,
      amount numeric(18,4) NOT NULL,
      currency varchar(3) NOT NULL,
      reason varchar(30) NULL,
      note varchar(300) NULL,
      status varchar(12) NOT NULL DEFAULT 'pending',
      failure_code varchar(100) NULL,
      idempotency_key varchar(100) NOT NULL,
      pos_refund_id uuid NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_pay_refunds_amount CHECK (amount > 0),
      CONSTRAINT ck_pay_refunds_status CHECK (status IN ('pending','succeeded','failed','canceled'))
    );
    CREATE UNIQUE INDEX ux_pay_refunds_key ON ${APP}.pay_refunds (intent_id, idempotency_key);
    CREATE UNIQUE INDEX ux_pay_refunds_provider ON ${APP}.pay_refunds (provider_refund_id)
      WHERE provider_refund_id IS NOT NULL;

    CREATE TABLE ${APP}.pay_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      config_id uuid NULL REFERENCES ${APP}.pay_provider_configs(id) ON DELETE SET NULL,
      provider_code varchar(30) NOT NULL,
      event_id varchar(100) NOT NULL,
      event_type varchar(100) NOT NULL,
      payload jsonb NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'received',
      error varchar(500) NULL,
      intent_id uuid NULL REFERENCES ${APP}.pay_intents(id) ON DELETE SET NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      processed_at timestamptz NULL,
      CONSTRAINT ux_pay_events UNIQUE (provider_code, event_id),
      CONSTRAINT ck_pay_events_status CHECK (status IN ('received','processed','ignored','failed'))
    );
    CREATE INDEX ix_pay_events_received ON ${APP}.pay_events (received_at DESC);

    CREATE TABLE ${APP}.pay_disputes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      intent_id uuid NULL REFERENCES ${APP}.pay_intents(id) ON DELETE SET NULL,
      provider_code varchar(30) NOT NULL,
      provider_dispute_id varchar(100) NOT NULL,
      provider_intent_id varchar(100) NULL,
      amount numeric(18,4) NOT NULL,
      currency varchar(3) NOT NULL,
      reason varchar(60) NULL,
      status varchar(40) NOT NULL,
      outcome varchar(10) NULL,
      evidence_due_by timestamptz NULL,
      note varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      closed_at timestamptz NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ux_pay_disputes UNIQUE (provider_code, provider_dispute_id),
      CONSTRAINT ck_pay_disputes_outcome CHECK (outcome IS NULL OR outcome IN ('won','lost'))
    );

    CREATE TABLE ${APP}.pay_fee_schedules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_code varchar(30) NOT NULL,
      method_type varchar(30) NOT NULL DEFAULT 'card',
      currency varchar(3) NULL,
      percent numeric(7,4) NOT NULL DEFAULT 0,
      fixed_amount numeric(18,4) NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_pay_fee_percent CHECK (percent >= 0 AND percent <= 100),
      CONSTRAINT ck_pay_fee_fixed CHECK (fixed_amount >= 0)
    );
    CREATE UNIQUE INDEX ux_pay_fee_schedules ON ${APP}.pay_fee_schedules
      (provider_code, method_type, COALESCE(currency, 'XXX'));

    CREATE TABLE ${APP}.pay_reconciliations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      config_id uuid NOT NULL REFERENCES ${APP}.pay_provider_configs(id) ON DELETE RESTRICT,
      provider_code varchar(30) NOT NULL,
      period_from date NOT NULL,
      period_to date NOT NULL,
      source varchar(20) NOT NULL DEFAULT 'provider_api',
      status varchar(20) NOT NULL DEFAULT 'draft',
      line_count integer NOT NULL DEFAULT 0,
      matched_count integer NOT NULL DEFAULT 0,
      mismatch_count integer NOT NULL DEFAULT 0,
      missing_local_count integer NOT NULL DEFAULT 0,
      missing_at_provider_count integer NOT NULL DEFAULT 0,
      provider_gross numeric(18,4) NOT NULL DEFAULT 0,
      provider_fees numeric(18,4) NOT NULL DEFAULT 0,
      local_total numeric(18,4) NOT NULL DEFAULT 0,
      missing_at_provider jsonb NOT NULL DEFAULT '[]'::jsonb,
      note varchar(500) NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      closed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      closed_at timestamptz NULL,
      CONSTRAINT ck_pay_recon_period CHECK (period_to >= period_from),
      CONSTRAINT ck_pay_recon_source CHECK (source IN ('provider_api','import')),
      CONSTRAINT ck_pay_recon_status CHECK (status IN ('draft','matched','has_differences','closed'))
    );
    CREATE INDEX ix_pay_recon_created ON ${APP}.pay_reconciliations (created_at DESC);

    CREATE TABLE ${APP}.pay_reconciliation_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      reconciliation_id uuid NOT NULL REFERENCES ${APP}.pay_reconciliations(id) ON DELETE CASCADE,
      provider_txn_id varchar(100) NOT NULL,
      provider_ref varchar(100) NULL,
      kind varchar(20) NOT NULL,
      gross numeric(18,4) NOT NULL,
      fee numeric(18,4) NOT NULL DEFAULT 0,
      net numeric(18,4) NOT NULL,
      currency varchar(3) NOT NULL,
      occurred_at timestamptz NULL,
      intent_id uuid NULL REFERENCES ${APP}.pay_intents(id) ON DELETE SET NULL,
      refund_id uuid NULL REFERENCES ${APP}.pay_refunds(id) ON DELETE SET NULL,
      local_amount numeric(18,4) NULL,
      match_status varchar(20) NOT NULL,
      note varchar(300) NULL,
      CONSTRAINT ux_pay_recon_lines UNIQUE (reconciliation_id, provider_txn_id),
      CONSTRAINT ck_pay_recon_line_kind CHECK (kind IN ('charge','refund','fee','payout','dispute','other')),
      CONSTRAINT ck_pay_recon_line_match CHECK (match_status IN
        ('matched','amount_mismatch','missing_local','ignored','acknowledged'))
    );
    CREATE INDEX ix_pay_recon_lines_status ON ${APP}.pay_reconciliation_lines (reconciliation_id, match_status);
  `);

  await knex.raw(`
    CREATE TABLE ${APP}.cnx_connectors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(60) NOT NULL,
      name varchar(120) NOT NULL,
      description varchar(500) NULL,
      base_url varchar(500) NOT NULL,
      auth_type varchar(30) NOT NULL DEFAULT 'none',
      auth_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      credentials_enc text NULL,
      default_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
      timeout_ms integer NOT NULL DEFAULT 10000,
      retry_max smallint NOT NULL DEFAULT 2,
      retry_backoff_ms integer NOT NULL DEFAULT 500,
      enabled boolean NOT NULL DEFAULT false,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NULL,
      CONSTRAINT ux_cnx_connectors_code UNIQUE (code),
      CONSTRAINT ck_cnx_auth CHECK (auth_type IN
        ('none','api_key_header','api_key_query','bearer','basic','oauth2_client_credentials')),
      CONSTRAINT ck_cnx_timeout CHECK (timeout_ms BETWEEN 500 AND 60000),
      CONSTRAINT ck_cnx_retry CHECK (retry_max BETWEEN 0 AND 5 AND retry_backoff_ms BETWEEN 50 AND 30000)
    );

    CREATE TABLE ${APP}.cnx_endpoints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      connector_id uuid NOT NULL REFERENCES ${APP}.cnx_connectors(id) ON DELETE CASCADE,
      code varchar(60) NOT NULL,
      name varchar(120) NOT NULL,
      method varchar(8) NOT NULL DEFAULT 'POST',
      path varchar(500) NOT NULL,
      query_template jsonb NOT NULL DEFAULT '{}'::jsonb,
      headers_template jsonb NOT NULL DEFAULT '{}'::jsonb,
      body_template jsonb NULL,
      request_mapping jsonb NOT NULL DEFAULT '[]'::jsonb,
      response_mapping jsonb NOT NULL DEFAULT '[]'::jsonb,
      success_statuses jsonb NOT NULL DEFAULT '[200,201,202,204]'::jsonb,
      idempotent boolean NOT NULL DEFAULT false,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ux_cnx_endpoints UNIQUE (connector_id, code),
      CONSTRAINT ck_cnx_endpoint_method CHECK (method IN ('GET','POST','PUT','PATCH','DELETE'))
    );

    CREATE TABLE ${APP}.cnx_request_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      connector_id uuid NOT NULL REFERENCES ${APP}.cnx_connectors(id) ON DELETE CASCADE,
      endpoint_id uuid NULL REFERENCES ${APP}.cnx_endpoints(id) ON DELETE SET NULL,
      endpoint_code varchar(60) NULL,
      trigger varchar(10) NOT NULL DEFAULT 'api',
      method varchar(8) NOT NULL,
      url varchar(1000) NOT NULL,
      request_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
      request_body text NULL,
      response_status integer NULL,
      response_body text NULL,
      attempts smallint NOT NULL DEFAULT 1,
      duration_ms integer NOT NULL DEFAULT 0,
      ok boolean NOT NULL DEFAULT false,
      error varchar(500) NULL,
      correlation_id varchar(100) NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_cnx_log_trigger CHECK (trigger IN ('test','api','system'))
    );
    CREATE INDEX ix_cnx_log_connector ON ${APP}.cnx_request_log (connector_id, created_at DESC);
    CREATE INDEX ix_cnx_log_created ON ${APP}.cnx_request_log (created_at);
  `);

  await knex.raw(`
    CREATE TABLE ${APP}.scl_scales (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE SET NULL,
      device_id uuid NULL REFERENCES ${APP}.dev_devices(id) ON DELETE SET NULL,
      code varchar(40) NOT NULL,
      name varchar(100) NOT NULL,
      protocol varchar(30) NOT NULL DEFAULT 'generic_ascii',
      protocol_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      unit varchar(4) NOT NULL DEFAULT 'kg',
      decimals smallint NOT NULL DEFAULT 3,
      capacity numeric(14,4) NULL,
      stable_required boolean NOT NULL DEFAULT true,
      max_age_seconds integer NOT NULL DEFAULT 10,
      tare_preset numeric(14,4) NOT NULL DEFAULT 0,
      token_hash varchar(64) NULL,
      token_rotated_at timestamptz NULL,
      last_seen_at timestamptz NULL,
      last_reading_at timestamptz NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_scl_scales_protocol CHECK (protocol IN
        ('generic_ascii','cas_standard','mettler_sics','toledo_8217','custom_regex','json')),
      CONSTRAINT ck_scl_scales_unit CHECK (unit IN ('kg','g','lb','oz')),
      CONSTRAINT ck_scl_scales_decimals CHECK (decimals BETWEEN 0 AND 4),
      CONSTRAINT ck_scl_scales_age CHECK (max_age_seconds BETWEEN 1 AND 600),
      CONSTRAINT ck_scl_scales_tare CHECK (tare_preset >= 0)
    );
    CREATE UNIQUE INDEX ux_scl_scales_code ON ${APP}.scl_scales (branch_id, lower(code));
    CREATE UNIQUE INDEX ux_scl_scales_token ON ${APP}.scl_scales (token_hash) WHERE token_hash IS NOT NULL;
    CREATE INDEX ix_scl_scales_terminal ON ${APP}.scl_scales (terminal_id) WHERE terminal_id IS NOT NULL;

    CREATE TABLE ${APP}.scl_readings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scale_id uuid NOT NULL REFERENCES ${APP}.scl_scales(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      gross numeric(14,4) NOT NULL,
      tare numeric(14,4) NOT NULL DEFAULT 0,
      net numeric(14,4) NOT NULL,
      unit varchar(4) NOT NULL,
      stable boolean NOT NULL,
      overload boolean NOT NULL DEFAULT false,
      source varchar(10) NOT NULL DEFAULT 'bridge',
      raw varchar(300) NULL,
      client_generated_id varchar(64) NULL,
      recorded_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      consumed_at timestamptz NULL,
      consumed_purpose varchar(20) NULL,
      consumed_ref uuid NULL,
      consumed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ck_scl_readings_source CHECK (source IN ('bridge','manual')),
      CONSTRAINT ck_scl_readings_purpose CHECK (consumed_purpose IS NULL OR consumed_purpose IN
        ('pos_line','goods_receipt','other'))
    );
    CREATE UNIQUE INDEX ux_scl_readings_cgid ON ${APP}.scl_readings (scale_id, client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_scl_readings_scale ON ${APP}.scl_readings (scale_id, recorded_at DESC);
    CREATE INDEX ix_scl_readings_purge ON ${APP}.scl_readings (received_at) WHERE consumed_at IS NULL;

    CREATE TABLE ${APP}.scl_commands (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scale_id uuid NOT NULL REFERENCES ${APP}.scl_scales(id) ON DELETE CASCADE,
      command varchar(10) NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'pending',
      result varchar(200) NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_scl_commands_cmd CHECK (command IN ('tare','zero')),
      CONSTRAINT ck_scl_commands_status CHECK (status IN ('pending','sent','done','failed'))
    );
    CREATE INDEX ix_scl_commands_scale ON ${APP}.scl_commands (scale_id, status, created_at);

    CREATE TABLE ${APP}.scl_item_weigh_config (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope varchar(10) NOT NULL,
      item_id uuid NOT NULL,
      weigh_unit varchar(4) NOT NULL DEFAULT 'kg',
      require_scale boolean NOT NULL DEFAULT true,
      tare_default numeric(14,4) NOT NULL DEFAULT 0,
      tolerance_pct numeric(6,2) NOT NULL DEFAULT 2.00,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ux_scl_item_weigh UNIQUE (scope, item_id),
      CONSTRAINT ck_scl_item_scope CHECK (scope IN ('menu','inventory')),
      CONSTRAINT ck_scl_item_unit CHECK (weigh_unit IN ('kg','g','lb','oz')),
      CONSTRAINT ck_scl_item_tol CHECK (tolerance_pct >= 0 AND tolerance_pct <= 100)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.scl_item_weigh_config;
    DROP TABLE IF EXISTS ${APP}.scl_commands;
    DROP TABLE IF EXISTS ${APP}.scl_readings;
    DROP TABLE IF EXISTS ${APP}.scl_scales;
    DROP TABLE IF EXISTS ${APP}.cnx_request_log;
    DROP TABLE IF EXISTS ${APP}.cnx_endpoints;
    DROP TABLE IF EXISTS ${APP}.cnx_connectors;
    DROP TABLE IF EXISTS ${APP}.pay_reconciliation_lines;
    DROP TABLE IF EXISTS ${APP}.pay_reconciliations;
    DROP TABLE IF EXISTS ${APP}.pay_fee_schedules;
    DROP TABLE IF EXISTS ${APP}.pay_disputes;
    DROP TABLE IF EXISTS ${APP}.pay_events;
    DROP TABLE IF EXISTS ${APP}.pay_refunds;
    DROP TABLE IF EXISTS ${APP}.pay_intents;
    DROP TABLE IF EXISTS ${APP}.pay_provider_configs;
  `);
}

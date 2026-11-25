import type { Knex } from 'knex';

const APP = 'app';

/*
 * MKT — marketing campaigns and messaging (SRS م-2).
 *
 * - Single restaurant: no tenant_id / RLS / queue; plain timers drive the jobs.
 * - mkt_consents is an append-only history (marketing consent per channel),
 *   separate from the CRM data-processing consent. The latest row per
 *   (customer, channel) is the current state.
 * - Messages go through a MessageProvider interface; the default "log"
 *   provider writes to mkt_message_log (no SMS/WhatsApp provider exists yet).
 * - mkt_messages.idempotency_key and (campaign_id, customer_id, channel)
 *   make a send happen at most once per recipient.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.mkt_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      window_start varchar(5) NOT NULL DEFAULT '09:00',
      window_end varchar(5) NOT NULL DEFAULT '21:00',
      blocked_dates date[] NOT NULL DEFAULT '{}',
      freq_cap_count integer NOT NULL DEFAULT 2,
      freq_cap_hours integer NOT NULL DEFAULT 24,
      default_throttle_per_minute integer NOT NULL DEFAULT 60,
      attribution_window_days integer NOT NULL DEFAULT 7,
      consent_validity_months integer,
      channel_costs jsonb NOT NULL DEFAULT '{"sms":"0.0250","whatsapp":"0.0150","email":"0.0010","push":"0.0000"}'::jsonb,
      unsubscribe_url_template varchar(300) NOT NULL DEFAULT 'https://example.invalid/unsubscribe/{token}',
      click_url_template varchar(300) NOT NULL DEFAULT 'https://example.invalid/api/v1/public/marketing/c/{token}',
      token_ttl_days integer NOT NULL DEFAULT 365,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_mkt_settings_single CHECK (id = 1),
      CONSTRAINT ck_mkt_settings_window CHECK (
        window_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        AND window_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        AND window_start < window_end
      ),
      CONSTRAINT ck_mkt_settings_cap CHECK (freq_cap_count >= 0 AND freq_cap_hours > 0),
      CONSTRAINT ck_mkt_settings_throttle CHECK (default_throttle_per_minute BETWEEN 1 AND 6000),
      CONSTRAINT ck_mkt_settings_attr CHECK (attribution_window_days BETWEEN 1 AND 90)
    );
    INSERT INTO ${APP}.mkt_settings (id) VALUES (1);

    CREATE TABLE ${APP}.mkt_provider_configs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      channel varchar(10) NOT NULL,
      provider_code varchar(40) NOT NULL,
      display_name varchar(100) NOT NULL,
      is_active boolean NOT NULL DEFAULT false,
      sender_id varchar(40),
      credentials_enc text,
      webhook_secret_hash varchar(64),
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      credit_balance numeric(18,4),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_mkt_provider_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_provider_credit CHECK (credit_balance IS NULL OR credit_balance >= 0),
      CONSTRAINT ux_mkt_provider UNIQUE (channel, provider_code)
    );
    CREATE UNIQUE INDEX ux_mkt_provider_active
      ON ${APP}.mkt_provider_configs (channel) WHERE is_active;
    INSERT INTO ${APP}.mkt_provider_configs
      (channel, provider_code, display_name, is_active, config)
    VALUES
      ('sms','log','Log provider (no real sending)',true,'{"auto_deliver":true}'),
      ('whatsapp','log','Log provider (no real sending)',true,'{"auto_deliver":true}'),
      ('email','log','Log provider (no real sending)',true,'{"auto_deliver":true}'),
      ('push','log','Log provider (no real sending)',true,'{"auto_deliver":true}');

    CREATE TABLE ${APP}.mkt_templates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(60) NOT NULL,
      name varchar(150) NOT NULL,
      channel varchar(10) NOT NULL,
      message_class varchar(15) NOT NULL DEFAULT 'marketing',
      subject_ar varchar(200),
      subject_en varchar(200),
      body_ar text,
      body_en text,
      is_active boolean NOT NULL DEFAULT true,
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ux_mkt_templates_code UNIQUE (code),
      CONSTRAINT ck_mkt_templates_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_templates_class CHECK (message_class IN ('marketing','transactional')),
      CONSTRAINT ck_mkt_templates_body CHECK (body_ar IS NOT NULL OR body_en IS NOT NULL)
    );

    CREATE TABLE ${APP}.mkt_campaigns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      channel varchar(10) NOT NULL,
      fallback_channel varchar(10),
      status varchar(12) NOT NULL DEFAULT 'draft',
      audience_type varchar(15) NOT NULL,
      audience_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      template_id uuid NOT NULL REFERENCES ${APP}.mkt_templates(id),
      locale varchar(2) NOT NULL DEFAULT 'ar',
      scheduled_at timestamptz,
      started_at timestamptz,
      completed_at timestamptz,
      cancelled_at timestamptz,
      cancel_reason varchar(300),
      pause_reason varchar(300),
      throttle_per_minute integer,
      send_window_policy varchar(8) NOT NULL DEFAULT 'defer',
      coupon_code varchar(40),
      link_url varchar(500),
      control_group_pct smallint NOT NULL DEFAULT 0,
      attribution_window_days integer,
      budget_limit numeric(18,4),
      estimated_cost numeric(18,4) NOT NULL DEFAULT 0,
      actual_cost numeric(18,4) NOT NULL DEFAULT 0,
      launch_idempotency_key varchar(100),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ck_mkt_campaigns_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_campaigns_fallback CHECK (fallback_channel IS NULL OR (fallback_channel IN ('sms','whatsapp','email','push') AND fallback_channel <> channel)),
      CONSTRAINT ck_mkt_campaigns_status CHECK (status IN ('draft','scheduled','running','paused','completed','cancelled','failed')),
      CONSTRAINT ck_mkt_campaigns_audience CHECK (audience_type IN ('segment','occasion','filter','loyalty_expiry','all_consented')),
      CONSTRAINT ck_mkt_campaigns_locale CHECK (locale IN ('ar','en')),
      CONSTRAINT ck_mkt_campaigns_policy CHECK (send_window_policy IN ('defer','reject')),
      CONSTRAINT ck_mkt_campaigns_control CHECK (control_group_pct BETWEEN 0 AND 50),
      CONSTRAINT ck_mkt_campaigns_throttle CHECK (throttle_per_minute IS NULL OR throttle_per_minute BETWEEN 1 AND 6000)
    );
    CREATE INDEX ix_mkt_campaigns_status ON ${APP}.mkt_campaigns (status, scheduled_at);
    CREATE UNIQUE INDEX ux_mkt_campaigns_launch_key
      ON ${APP}.mkt_campaigns (launch_idempotency_key) WHERE launch_idempotency_key IS NOT NULL;

    CREATE TABLE ${APP}.mkt_automations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      trigger_type varchar(15) NOT NULL,
      trigger_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      channel varchar(10) NOT NULL,
      fallback_channel varchar(10),
      template_id uuid NOT NULL REFERENCES ${APP}.mkt_templates(id),
      locale varchar(2) NOT NULL DEFAULT 'ar',
      delay_minutes integer NOT NULL DEFAULT 0,
      cooldown_days integer NOT NULL DEFAULT 30,
      coupon_code varchar(40),
      link_url varchar(500),
      status varchar(8) NOT NULL DEFAULT 'draft',
      last_evaluated_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ck_mkt_auto_trigger CHECK (trigger_type IN ('birthday','anniversary','first_order','lapsed')),
      CONSTRAINT ck_mkt_auto_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_auto_fallback CHECK (fallback_channel IS NULL OR (fallback_channel IN ('sms','whatsapp','email','push') AND fallback_channel <> channel)),
      CONSTRAINT ck_mkt_auto_locale CHECK (locale IN ('ar','en')),
      CONSTRAINT ck_mkt_auto_status CHECK (status IN ('draft','active','paused')),
      CONSTRAINT ck_mkt_auto_delay CHECK (delay_minutes BETWEEN 0 AND 43200),
      CONSTRAINT ck_mkt_auto_cooldown CHECK (cooldown_days BETWEEN 0 AND 730)
    );

    CREATE TABLE ${APP}.mkt_automation_enrollments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      automation_id uuid NOT NULL REFERENCES ${APP}.mkt_automations(id),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      trigger_key varchar(60) NOT NULL,
      state varchar(12) NOT NULL DEFAULT 'scheduled',
      reason varchar(60),
      enrolled_at timestamptz NOT NULL DEFAULT now(),
      scheduled_at timestamptz NOT NULL,
      message_id uuid,
      CONSTRAINT ck_mkt_enroll_state CHECK (state IN ('scheduled','sent','cancelled','skipped')),
      CONSTRAINT ux_mkt_enroll_key UNIQUE (automation_id, customer_id, trigger_key)
    );
    CREATE INDEX ix_mkt_enroll_customer
      ON ${APP}.mkt_automation_enrollments (automation_id, customer_id, enrolled_at DESC);

    CREATE TABLE ${APP}.mkt_messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campaign_id uuid REFERENCES ${APP}.mkt_campaigns(id),
      automation_id uuid REFERENCES ${APP}.mkt_automations(id),
      enrollment_id uuid REFERENCES ${APP}.mkt_automation_enrollments(id),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      template_id uuid NOT NULL REFERENCES ${APP}.mkt_templates(id),
      locale varchar(2) NOT NULL DEFAULT 'ar',
      channel varchar(10) NOT NULL,
      fallback_channel varchar(10),
      switched_from_channel varchar(10),
      message_class varchar(15) NOT NULL DEFAULT 'marketing',
      idempotency_key varchar(120) NOT NULL,
      status varchar(24) NOT NULL DEFAULT 'queued',
      is_control boolean NOT NULL DEFAULT false,
      destination varchar(200),
      coupon_code varchar(40),
      link_url varchar(500),
      tracking_token varchar(40) NOT NULL,
      rendered_subject varchar(300),
      rendered_body text,
      segments_count integer NOT NULL DEFAULT 1,
      cost_amount numeric(18,4) NOT NULL DEFAULT 0,
      provider_code varchar(40),
      provider_message_id varchar(120),
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz,
      defer_reason varchar(40),
      error_code varchar(60),
      error_message varchar(500),
      sent_at timestamptz,
      delivered_at timestamptz,
      opened_at timestamptz,
      clicked_at timestamptz,
      failed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_mkt_messages_idem UNIQUE (idempotency_key),
      CONSTRAINT ux_mkt_messages_token UNIQUE (tracking_token),
      CONSTRAINT ck_mkt_messages_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_messages_class CHECK (message_class IN ('marketing','transactional')),
      CONSTRAINT ck_mkt_messages_source CHECK (campaign_id IS NOT NULL OR automation_id IS NOT NULL),
      CONSTRAINT ck_mkt_messages_status CHECK (status IN (
        'queued','sending','sent','delivered','failed','invalid_destination',
        'suppressed_no_consent','suppressed_blocklist','suppressed_frequency_cap',
        'control_holdout','cancelled','cancelled_exit_condition'
      ))
    );
    CREATE UNIQUE INDEX ux_mkt_messages_campaign
      ON ${APP}.mkt_messages (campaign_id, customer_id, channel) WHERE campaign_id IS NOT NULL AND switched_from_channel IS NULL;
    CREATE INDEX ix_mkt_messages_campaign_status ON ${APP}.mkt_messages (campaign_id, status);
    CREATE INDEX ix_mkt_messages_due
      ON ${APP}.mkt_messages (status, next_attempt_at);
    CREATE INDEX ix_mkt_messages_customer_sent
      ON ${APP}.mkt_messages (customer_id, sent_at DESC);
    CREATE INDEX ix_mkt_messages_provider_id
      ON ${APP}.mkt_messages (provider_message_id) WHERE provider_message_id IS NOT NULL;

    ALTER TABLE ${APP}.mkt_automation_enrollments
      ADD CONSTRAINT fk_mkt_enroll_message FOREIGN KEY (message_id)
      REFERENCES ${APP}.mkt_messages(id);

    CREATE TABLE ${APP}.mkt_message_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      message_id uuid REFERENCES ${APP}.mkt_messages(id),
      provider_code varchar(40) NOT NULL,
      channel varchar(10) NOT NULL,
      destination varchar(200),
      sender_id varchar(40),
      subject varchar(300),
      body text,
      status varchar(20) NOT NULL,
      response jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_mkt_message_log_message ON ${APP}.mkt_message_log (message_id, created_at);

    CREATE TABLE ${APP}.mkt_consents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      seq bigint GENERATED ALWAYS AS IDENTITY,
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      channel varchar(10) NOT NULL,
      status varchar(10) NOT NULL,
      source varchar(30) NOT NULL,
      consent_text text,
      ip_address varchar(45),
      reason varchar(200),
      expires_at timestamptz,
      campaign_id uuid REFERENCES ${APP}.mkt_campaigns(id),
      recorded_by uuid,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mkt_consents_channel CHECK (channel IN ('sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_consents_status CHECK (status IN ('granted','withdrawn'))
    );
    CREATE INDEX ix_mkt_consents_state
      ON ${APP}.mkt_consents (customer_id, channel, seq DESC);

    CREATE FUNCTION ${APP}.mkt_consents_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'mkt_consents is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_mkt_consents_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.mkt_consents
      FOR EACH ROW EXECUTE FUNCTION ${APP}.mkt_consents_immutable();

    CREATE TABLE ${APP}.mkt_unsubscribe_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash varchar(64) NOT NULL,
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      message_id uuid REFERENCES ${APP}.mkt_messages(id),
      campaign_id uuid REFERENCES ${APP}.mkt_campaigns(id),
      channel varchar(10),
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_mkt_unsub_hash UNIQUE (token_hash)
    );

    CREATE TABLE ${APP}.mkt_suppressions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      identifier_type varchar(10) NOT NULL,
      identifier_value varchar(200) NOT NULL,
      channel varchar(10) NOT NULL DEFAULT 'all',
      reason varchar(20) NOT NULL,
      source varchar(30) NOT NULL,
      note varchar(300),
      expires_at timestamptz,
      lifted_at timestamptz,
      lifted_by uuid,
      lift_reason varchar(300),
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      CONSTRAINT ck_mkt_supp_type CHECK (identifier_type IN ('phone','email','customer')),
      CONSTRAINT ck_mkt_supp_channel CHECK (channel IN ('all','sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_supp_reason CHECK (reason IN ('unsubscribed','manual','complaint','bounce','import','legal'))
    );
    CREATE UNIQUE INDEX ux_mkt_supp_active
      ON ${APP}.mkt_suppressions (identifier_type, identifier_value, channel)
      WHERE lifted_at IS NULL;
    CREATE INDEX ix_mkt_supp_lookup
      ON ${APP}.mkt_suppressions (identifier_value) WHERE lifted_at IS NULL;

    CREATE TABLE ${APP}.mkt_budgets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      channel varchar(10) NOT NULL DEFAULT 'all',
      period_month date NOT NULL,
      limit_amount numeric(18,4) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ck_mkt_budgets_channel CHECK (channel IN ('all','sms','whatsapp','email','push')),
      CONSTRAINT ck_mkt_budgets_limit CHECK (limit_amount >= 0),
      CONSTRAINT ck_mkt_budgets_month CHECK (period_month = date_trunc('month', period_month)::date),
      CONSTRAINT ux_mkt_budgets UNIQUE (channel, period_month)
    );

    CREATE TABLE ${APP}.mkt_attributions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campaign_id uuid NOT NULL REFERENCES ${APP}.mkt_campaigns(id),
      invoice_id uuid NOT NULL REFERENCES ${APP}.pos_invoices(id),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      attribution_type varchar(10) NOT NULL,
      is_control boolean NOT NULL DEFAULT false,
      revenue_amount numeric(18,4) NOT NULL,
      cogs_amount numeric(18,4),
      margin_amount numeric(18,4),
      invoice_issued_at timestamptz NOT NULL,
      attributed_at timestamptz NOT NULL DEFAULT now(),
      reversed_at timestamptz,
      CONSTRAINT ck_mkt_attr_type CHECK (attribution_type IN ('coupon','window')),
      CONSTRAINT ux_mkt_attr_invoice UNIQUE (invoice_id)
    );
    CREATE INDEX ix_mkt_attr_campaign ON ${APP}.mkt_attributions (campaign_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.mkt_attributions;
    DROP TABLE IF EXISTS ${APP}.mkt_budgets;
    DROP TABLE IF EXISTS ${APP}.mkt_suppressions;
    DROP TABLE IF EXISTS ${APP}.mkt_unsubscribe_tokens;
    DROP TRIGGER IF EXISTS trg_mkt_consents_immutable ON ${APP}.mkt_consents;
    DROP TABLE IF EXISTS ${APP}.mkt_consents;
    DROP FUNCTION IF EXISTS ${APP}.mkt_consents_immutable();
    DROP TABLE IF EXISTS ${APP}.mkt_message_log;
    ALTER TABLE ${APP}.mkt_automation_enrollments DROP CONSTRAINT IF EXISTS fk_mkt_enroll_message;
    DROP TABLE IF EXISTS ${APP}.mkt_messages;
    DROP TABLE IF EXISTS ${APP}.mkt_automation_enrollments;
    DROP TABLE IF EXISTS ${APP}.mkt_automations;
    DROP TABLE IF EXISTS ${APP}.mkt_campaigns;
    DROP TABLE IF EXISTS ${APP}.mkt_templates;
    DROP TABLE IF EXISTS ${APP}.mkt_provider_configs;
    DROP TABLE IF EXISTS ${APP}.mkt_settings;
  `);
}

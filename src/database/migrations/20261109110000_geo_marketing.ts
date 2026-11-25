import type { Knex } from 'knex';

const APP = 'app';

/*
 * N2_GEO_MKT - geo-proximity marketing (wave 3).
 *
 * - mkt_geo_settings   one row: master switch, radius, cooldowns, daily caps
 * - mkt_geo_fences     per branch: radius + contact data for the vCard / pass
 *                      (coordinates default to branches.latitude/longitude)
 * - mkt_geo_consent_texts   versioned consent wording per purpose
 * - mkt_geo_subscribers     a device (and optionally a CRM customer) that opted in
 * - mkt_geo_consents        append-only consent history per purpose (like mkt_consents)
 * - mkt_geo_offers          the offers shown near a branch
 * - mkt_geo_pings           one row per accepted location ping (NO raw coordinates)
 * - mkt_geo_deliveries      every offer event (inline / whatsapp / sms)
 * - mkt_geo_phone_codes     one-time codes that prove a phone number belongs to the person
 * - mkt_geo_wallet_config   Apple / Google Wallet settings (secrets encrypted)
 * - mkt_geo_passes          passes issued (serial numbers)
 *
 * Marketing channel consent (sms / whatsapp / email / push) is ALSO written to
 * the existing append-only mkt_consents when the subscriber is a CRM customer,
 * so campaigns, the suppression list and STOP handling keep working unchanged.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.mkt_geo_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      enabled boolean NOT NULL DEFAULT false,
      default_radius_m integer NOT NULL DEFAULT 300,
      min_accuracy_m integer NOT NULL DEFAULT 150,
      offer_cooldown_minutes integer NOT NULL DEFAULT 720,
      subscriber_cooldown_minutes integer NOT NULL DEFAULT 120,
      daily_cap_per_subscriber integer NOT NULL DEFAULT 1,
      daily_cap_paid_messages integer NOT NULL DEFAULT 200,
      min_ping_interval_seconds integer NOT NULL DEFAULT 60,
      paid_channel_order jsonb NOT NULL DEFAULT '["whatsapp","sms"]'::jsonb,
      require_phone_verification boolean NOT NULL DEFAULT true,
      respect_quiet_hours boolean NOT NULL DEFAULT true,
      ping_retention_days integer NOT NULL DEFAULT 30,
      public_base_url varchar(300),
      optout_url_template varchar(300) NOT NULL DEFAULT 'https://example.invalid/geo/optout/{token}',
      wallet_mock_enabled boolean NOT NULL DEFAULT false,
      pass_org_name varchar(100),
      pass_description varchar(150) NOT NULL DEFAULT 'Restaurant offer',
      pass_brand_color varchar(7) NOT NULL DEFAULT '#0F766E',
      pass_text_color varchar(7) NOT NULL DEFAULT '#FFFFFF',
      pass_validity_days integer NOT NULL DEFAULT 90,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_mkt_geo_settings_single CHECK (id = 1),
      CONSTRAINT ck_mkt_geo_settings_radius CHECK (default_radius_m BETWEEN 50 AND 5000),
      CONSTRAINT ck_mkt_geo_settings_acc CHECK (min_accuracy_m BETWEEN 10 AND 2000),
      CONSTRAINT ck_mkt_geo_settings_cd CHECK (offer_cooldown_minutes BETWEEN 0 AND 43200 AND subscriber_cooldown_minutes BETWEEN 0 AND 43200),
      CONSTRAINT ck_mkt_geo_settings_caps CHECK (daily_cap_per_subscriber BETWEEN 0 AND 20 AND daily_cap_paid_messages BETWEEN 0 AND 100000),
      CONSTRAINT ck_mkt_geo_settings_ping CHECK (min_ping_interval_seconds BETWEEN 0 AND 3600),
      CONSTRAINT ck_mkt_geo_settings_ret CHECK (ping_retention_days BETWEEN 1 AND 365),
      CONSTRAINT ck_mkt_geo_settings_pass CHECK (pass_validity_days BETWEEN 1 AND 730
        AND pass_brand_color ~ '^#[0-9A-Fa-f]{6}$' AND pass_text_color ~ '^#[0-9A-Fa-f]{6}$')
    );
    INSERT INTO ${APP}.mkt_geo_settings (id) VALUES (1);

    CREATE TABLE ${APP}.mkt_geo_fences (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id),
      latitude numeric(9,6),
      longitude numeric(9,6),
      radius_m integer,
      is_active boolean NOT NULL DEFAULT true,
      phone varchar(30),
      address varchar(300),
      website varchar(300),
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_mkt_geo_fences_coord CHECK (
        (latitude IS NULL AND longitude IS NULL)
        OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)),
      CONSTRAINT ck_mkt_geo_fences_radius CHECK (radius_m IS NULL OR radius_m BETWEEN 50 AND 5000)
    );

    CREATE TABLE ${APP}.mkt_geo_consent_texts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      purpose varchar(20) NOT NULL,
      version integer NOT NULL,
      text_ar text NOT NULL,
      text_en text NOT NULL,
      text_hash varchar(64) NOT NULL,
      is_current boolean NOT NULL DEFAULT true,
      published_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      CONSTRAINT ck_mkt_geo_text_purpose CHECK (purpose IN (
        'data_processing','marketing_sms','marketing_whatsapp','marketing_email',
        'marketing_push','location_offers','wallet_pass')),
      CONSTRAINT ux_mkt_geo_text UNIQUE (purpose, version)
    );
    CREATE UNIQUE INDEX ux_mkt_geo_text_current
      ON ${APP}.mkt_geo_consent_texts (purpose) WHERE is_current;

    CREATE TABLE ${APP}.mkt_geo_subscribers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash varchar(64) NOT NULL,
      customer_id uuid REFERENCES ${APP}.crm_customers(id),
      phone varchar(20),
      phone_verified boolean NOT NULL DEFAULT false,
      email varchar(200),
      display_name varchar(100),
      locale varchar(2) NOT NULL DEFAULT 'ar',
      branch_id uuid REFERENCES ${APP}.branches(id),
      table_id uuid,
      source varchar(10) NOT NULL DEFAULT 'qr_scan',
      created_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      last_ping_at timestamptz,
      erased_at timestamptz,
      CONSTRAINT ux_mkt_geo_subscribers_token UNIQUE (token_hash),
      CONSTRAINT ck_mkt_geo_subscribers_locale CHECK (locale IN ('ar','en')),
      CONSTRAINT ck_mkt_geo_subscribers_source CHECK (source IN ('qr_scan','pwa','staff'))
    );
    CREATE INDEX ix_mkt_geo_subscribers_phone ON ${APP}.mkt_geo_subscribers (phone) WHERE phone IS NOT NULL;
    CREATE INDEX ix_mkt_geo_subscribers_customer ON ${APP}.mkt_geo_subscribers (customer_id) WHERE customer_id IS NOT NULL;

    CREATE TABLE ${APP}.mkt_geo_consents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      seq bigint GENERATED ALWAYS AS IDENTITY,
      subscriber_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_subscribers(id),
      purpose varchar(20) NOT NULL,
      status varchar(10) NOT NULL,
      text_version integer,
      text_hash varchar(64),
      source varchar(20) NOT NULL,
      ip_address varchar(45),
      user_agent varchar(200),
      recorded_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mkt_geo_consents_purpose CHECK (purpose IN (
        'data_processing','marketing_sms','marketing_whatsapp','marketing_email',
        'marketing_push','location_offers','wallet_pass')),
      CONSTRAINT ck_mkt_geo_consents_status CHECK (status IN ('granted','withdrawn'))
    );
    CREATE INDEX ix_mkt_geo_consents_state
      ON ${APP}.mkt_geo_consents (subscriber_id, purpose, seq DESC);

    CREATE FUNCTION ${APP}.mkt_geo_consents_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'mkt_geo_consents is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_mkt_geo_consents_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.mkt_geo_consents
      FOR EACH ROW EXECUTE FUNCTION ${APP}.mkt_geo_consents_immutable();

    CREATE TABLE ${APP}.mkt_geo_offers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL,
      name varchar(150) NOT NULL,
      title_ar varchar(120) NOT NULL,
      title_en varchar(120) NOT NULL,
      body_ar varchar(300) NOT NULL,
      body_en varchar(300) NOT NULL,
      branch_id uuid REFERENCES ${APP}.branches(id),
      coupon_code varchar(40),
      link_url varchar(500),
      radius_m integer,
      valid_from timestamptz,
      valid_to timestamptz,
      days_of_week smallint[],
      time_from varchar(5),
      time_to varchar(5),
      channels jsonb NOT NULL DEFAULT '["inline","wallet","whatsapp","sms"]'::jsonb,
      priority integer NOT NULL DEFAULT 100,
      cooldown_minutes integer,
      is_active boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ux_mkt_geo_offers_code UNIQUE (code),
      CONSTRAINT ck_mkt_geo_offers_radius CHECK (radius_m IS NULL OR radius_m BETWEEN 50 AND 5000),
      CONSTRAINT ck_mkt_geo_offers_valid CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to),
      CONSTRAINT ck_mkt_geo_offers_time CHECK (
        (time_from IS NULL AND time_to IS NULL)
        OR (time_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND time_to ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND time_from < time_to)),
      CONSTRAINT ck_mkt_geo_offers_cd CHECK (cooldown_minutes IS NULL OR cooldown_minutes BETWEEN 0 AND 43200)
    );
    CREATE INDEX ix_mkt_geo_offers_active ON ${APP}.mkt_geo_offers (is_active, priority);

    CREATE TABLE ${APP}.mkt_geo_pings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      subscriber_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_subscribers(id),
      branch_id uuid REFERENCES ${APP}.branches(id),
      distance_m integer,
      accuracy_m integer,
      result varchar(24) NOT NULL,
      offer_id uuid REFERENCES ${APP}.mkt_geo_offers(id),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_mkt_geo_pings_sub ON ${APP}.mkt_geo_pings (subscriber_id, created_at DESC);
    CREATE INDEX ix_mkt_geo_pings_created ON ${APP}.mkt_geo_pings (created_at);

    CREATE TABLE ${APP}.mkt_geo_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      ping_id uuid REFERENCES ${APP}.mkt_geo_pings(id),
      subscriber_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_subscribers(id),
      offer_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_offers(id),
      channel varchar(10) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'pending',
      provider_code varchar(40),
      provider_message_id varchar(120),
      error_code varchar(60),
      cost_amount numeric(18,4) NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mkt_geo_deliveries_channel CHECK (channel IN ('inline','whatsapp','sms','push')),
      CONSTRAINT ck_mkt_geo_deliveries_status CHECK (status IN ('pending','returned','sent','delivered','failed','blocked'))
    );
    CREATE INDEX ix_mkt_geo_deliveries_sub_offer ON ${APP}.mkt_geo_deliveries (subscriber_id, offer_id, created_at DESC);
    CREATE INDEX ix_mkt_geo_deliveries_created ON ${APP}.mkt_geo_deliveries (created_at);
    CREATE INDEX ix_mkt_geo_deliveries_provider ON ${APP}.mkt_geo_deliveries (provider_message_id)
      WHERE provider_message_id IS NOT NULL;

    CREATE TABLE ${APP}.mkt_geo_phone_codes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      phone varchar(20) NOT NULL,
      code_hash varchar(64) NOT NULL,
      channel varchar(10) NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      ip varchar(45),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mkt_geo_codes_channel CHECK (channel IN ('sms','whatsapp'))
    );
    CREATE INDEX ix_mkt_geo_phone_codes_phone ON ${APP}.mkt_geo_phone_codes (phone, created_at DESC);

    CREATE TABLE ${APP}.mkt_geo_wallet_config (
      kind varchar(10) PRIMARY KEY,
      is_enabled boolean NOT NULL DEFAULT false,
      settings jsonb NOT NULL DEFAULT '{}'::jsonb,
      credentials_enc text,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_mkt_geo_wallet_kind CHECK (kind IN ('apple','google'))
    );
    INSERT INTO ${APP}.mkt_geo_wallet_config (kind) VALUES ('apple'), ('google');

    CREATE TABLE ${APP}.mkt_geo_passes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      subscriber_id uuid NOT NULL REFERENCES ${APP}.mkt_geo_subscribers(id),
      offer_id uuid REFERENCES ${APP}.mkt_geo_offers(id),
      branch_id uuid REFERENCES ${APP}.branches(id),
      platform varchar(10) NOT NULL,
      serial varchar(64) NOT NULL,
      mode varchar(10) NOT NULL,
      expires_at timestamptz,
      issued_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_mkt_geo_passes_platform CHECK (platform IN ('apple','google')),
      CONSTRAINT ck_mkt_geo_passes_mode CHECK (mode IN ('real','mock')),
      CONSTRAINT ux_mkt_geo_passes_serial UNIQUE (serial)
    );
    CREATE INDEX ix_mkt_geo_passes_sub ON ${APP}.mkt_geo_passes (subscriber_id, issued_at DESC);

    INSERT INTO ${APP}.mkt_geo_consent_texts (purpose, version, text_ar, text_en, text_hash) VALUES
    ('data_processing', 1,
     'أوافق على حفظ اسمي ورقم هاتفي لدى المطعم لأغراض خدمتي وعروضه، ويمكنني طلب حذفها في أي وقت.',
     'I agree that the restaurant stores my name and phone number to serve me and send me its offers. I can ask for deletion at any time.',
     encode(sha256(convert_to('data_processing:1:default', 'UTF8')), 'hex')),
    ('marketing_sms', 1,
     'أوافق على استلام رسائل SMS ترويجية من المطعم. يمكنني الإيقاف في أي وقت بالرد STOP أو إلغاء.',
     'I agree to receive promotional SMS messages from the restaurant. I can stop at any time by replying STOP.',
     encode(sha256(convert_to('marketing_sms:1:default', 'UTF8')), 'hex')),
    ('marketing_whatsapp', 1,
     'أوافق على استلام رسائل واتساب ترويجية من المطعم. يمكنني الإيقاف في أي وقت بالرد STOP أو إلغاء.',
     'I agree to receive promotional WhatsApp messages from the restaurant. I can stop at any time by replying STOP.',
     encode(sha256(convert_to('marketing_whatsapp:1:default', 'UTF8')), 'hex')),
    ('marketing_email', 1,
     'أوافق على استلام رسائل بريد ترويجية من المطعم. يمكنني إلغاء الاشتراك من رابط الرسالة.',
     'I agree to receive promotional e-mails from the restaurant. I can unsubscribe from the link in each message.',
     encode(sha256(convert_to('marketing_email:1:default', 'UTF8')), 'hex')),
    ('marketing_push', 1,
     'أوافق على استلام إشعارات ترويجية على جهازي.',
     'I agree to receive promotional notifications on my device.',
     encode(sha256(convert_to('marketing_push:1:default', 'UTF8')), 'hex')),
    ('location_offers', 1,
     'أوافق على أن يرسل جهازي موقعي التقريبي عندما أقترب من المطعم لأتلقى عرضاً. لا يحتفظ المطعم بإحداثياتي ويمكنني إيقاف ذلك في أي وقت.',
     'I agree that my device reports my approximate location when I am near the restaurant so I can receive an offer. The restaurant does not store my coordinates and I can turn this off at any time.',
     encode(sha256(convert_to('location_offers:1:default', 'UTF8')), 'hex')),
    ('wallet_pass', 1,
     'أوافق على إضافة بطاقة العرض إلى محفظة هاتفي؛ يعرضها الهاتف على شاشة القفل عند اقترابي من المطعم دون أن يعرف المطعم موقعي.',
     'I agree to add the offer card to my phone wallet; the phone shows it on the lock screen when I am near the restaurant, without the restaurant learning my location.',
     encode(sha256(convert_to('wallet_pass:1:default', 'UTF8')), 'hex'));
  `);

  /* runtime roles: USAGE on the identity sequence of mkt_geo_consents (same fix as 20261103130000) */
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT sn.nspname AS seq_schema, s.relname AS seq_name, tp.grantee AS grantee
          FROM pg_class s
          JOIN pg_namespace sn ON sn.oid = s.relnamespace
          JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
          JOIN pg_class t ON t.oid = d.refobjid
          JOIN information_schema.table_privileges tp
            ON tp.table_schema = sn.nspname
           AND tp.table_name = t.relname
           AND tp.privilege_type = 'INSERT'
         WHERE s.relkind = 'S'
           AND sn.nspname = '${APP}'
           AND t.relname LIKE 'mkt_geo_%'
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
    DROP TABLE IF EXISTS ${APP}.mkt_geo_passes;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_wallet_config;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_phone_codes;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_deliveries;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_pings;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_offers;
    DROP TRIGGER IF EXISTS trg_mkt_geo_consents_immutable ON ${APP}.mkt_geo_consents;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_consents;
    DROP FUNCTION IF EXISTS ${APP}.mkt_geo_consents_immutable();
    DROP TABLE IF EXISTS ${APP}.mkt_geo_subscribers;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_consent_texts;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_fences;
    DROP TABLE IF EXISTS ${APP}.mkt_geo_settings;
  `);
}

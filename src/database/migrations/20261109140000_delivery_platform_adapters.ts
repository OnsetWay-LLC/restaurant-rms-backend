import type { Knex } from 'knex';

const S = 'app';

/*
 * N5_DLV_PLAT (2026-11-09) — delivery aggregator adapters (Talabat, Careem,
 * custom_aggregator_1) on top of the D1 platform ports.
 *
 * dlvp_provider_configs  one adapter configuration per provider (disabled by
 *                        default; secrets stay in dlv_providers, encrypted)
 * dlvp_outbound_queue    status / menu pushes to the platform with retry and
 *                        dead letter
 * dlvp_menu_sync_state   last availability pushed per provider/branch/code
 * dlvp_ratings           ratings per order and per item coming from platforms
 *                        (until the RTG tables of N4_RET_RTG exist)
 * dlvp_stock_returns     audit of stock returned for cancelled/returned orders
 * dlv_platform_orders    two additive columns (last platform-side status)
 * No sequences are created, so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.dlvp_provider_configs (
      provider_id uuid PRIMARY KEY REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      adapter varchar(30) NOT NULL,
      display_name varchar(100) NULL,
      enabled boolean NOT NULL DEFAULT false,
      environment varchar(12) NOT NULL DEFAULT 'sandbox',
      base_url varchar(300) NULL,
      auth_mode varchar(30) NOT NULL DEFAULT 'bearer',
      api_key_header_name varchar(60) NULL,
      token_url varchar(300) NULL,
      client_id varchar(200) NULL,
      verify_mode varchar(24) NOT NULL DEFAULT 'hmac_sha256_hex',
      signature_header varchar(60) NOT NULL DEFAULT 'x-signature',
      event_id_path varchar(100) NULL,
      path_map jsonb NOT NULL DEFAULT '{}'::jsonb,
      endpoints jsonb NOT NULL DEFAULT '{}'::jsonb,
      timeout_ms integer NOT NULL DEFAULT 8000,
      max_retries integer NOT NULL DEFAULT 5,
      menu_sync_enabled boolean NOT NULL DEFAULT false,
      menu_sync_interval_minutes integer NOT NULL DEFAULT 5,
      last_test_at timestamptz NULL,
      last_test_ok boolean NULL,
      last_test_message varchar(300) NULL,
      updated_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_dlvp_cfg_adapter CHECK (adapter IN ('generic','talabat','careem','custom_aggregator_1')),
      CONSTRAINT ck_dlvp_cfg_env CHECK (environment IN ('sandbox','production')),
      CONSTRAINT ck_dlvp_cfg_auth CHECK (auth_mode IN ('none','bearer','api_key_header','basic','oauth_client_credentials')),
      CONSTRAINT ck_dlvp_cfg_verify CHECK (verify_mode IN ('hmac_sha256_hex','hmac_sha256_base64','shared_token','bearer_token')),
      CONSTRAINT ck_dlvp_cfg_limits CHECK (timeout_ms BETWEEN 1000 AND 60000
        AND max_retries BETWEEN 0 AND 10
        AND menu_sync_interval_minutes BETWEEN 1 AND 1440)
    );

    CREATE TABLE ${S}.dlvp_outbound_queue (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      branch_id uuid NULL REFERENCES ${S}.branches(id) ON DELETE SET NULL,
      platform_order_id uuid NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE SET NULL,
      external_order_id varchar(100) NULL,
      action varchar(24) NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      status varchar(14) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      claimed_at timestamptz NULL,
      last_http_status integer NULL,
      last_error varchar(500) NULL,
      last_response varchar(1000) NULL,
      dedupe_key varchar(200) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      sent_at timestamptz NULL,
      CONSTRAINT ck_dlvp_q_action CHECK (action IN
        ('accept','reject','ready','dispatched','cancel','menu_availability','menu_push')),
      CONSTRAINT ck_dlvp_q_status CHECK (status IN
        ('pending','sending','sent','skipped','dead_letter','discarded'))
    );
    CREATE UNIQUE INDEX ux_dlvp_q_dedupe ON ${S}.dlvp_outbound_queue (provider_id, dedupe_key)
      WHERE dedupe_key IS NOT NULL AND status IN ('pending','sending','sent');
    CREATE INDEX ix_dlvp_q_due ON ${S}.dlvp_outbound_queue (status, next_attempt_at);
    CREATE INDEX ix_dlvp_q_order ON ${S}.dlvp_outbound_queue (platform_order_id);

    CREATE TABLE ${S}.dlvp_menu_sync_state (
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE CASCADE,
      provider_code varchar(100) NOT NULL,
      available boolean NOT NULL,
      queue_id uuid NULL,
      pushed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (provider_id, branch_id, provider_code)
    );

    CREATE TABLE ${S}.dlvp_ratings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      branch_id uuid NULL REFERENCES ${S}.branches(id) ON DELETE SET NULL,
      platform_order_id uuid NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE SET NULL,
      external_order_id varchar(100) NOT NULL,
      scope varchar(5) NOT NULL,
      item_code varchar(100) NOT NULL DEFAULT '',
      item_name varchar(200) NULL,
      menu_item_id uuid NULL,
      stars smallint NOT NULL,
      comment varchar(1000) NULL,
      rated_at timestamptz NOT NULL DEFAULT now(),
      verified boolean NOT NULL DEFAULT false,
      raw jsonb NULL,
      rtg_synced_at timestamptz NULL,
      rtg_ref varchar(100) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlvp_rt_scope CHECK (scope IN ('order','item')),
      CONSTRAINT ck_dlvp_rt_stars CHECK (stars BETWEEN 1 AND 5),
      CONSTRAINT ux_dlvp_rt UNIQUE (provider_id, external_order_id, scope, item_code)
    );
    CREATE INDEX ix_dlvp_rt_branch ON ${S}.dlvp_ratings (branch_id, rated_at);
    CREATE INDEX ix_dlvp_rt_item ON ${S}.dlvp_ratings (menu_item_id) WHERE menu_item_id IS NOT NULL;

    CREATE TABLE ${S}.dlvp_stock_returns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      platform_order_id uuid NOT NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE CASCADE,
      disposition varchar(12) NOT NULL,
      reason varchar(300) NOT NULL,
      movements integer NOT NULL DEFAULT 0,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlvp_sr_disp CHECK (disposition IN ('resellable','waste'))
    );
    CREATE UNIQUE INDEX ux_dlvp_sr_order ON ${S}.dlvp_stock_returns (platform_order_id);

    ALTER TABLE ${S}.dlv_platform_orders
      ADD COLUMN IF NOT EXISTS platform_status varchar(40) NULL,
      ADD COLUMN IF NOT EXISTS platform_status_at timestamptz NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.dlv_platform_orders
      DROP COLUMN IF EXISTS platform_status_at,
      DROP COLUMN IF EXISTS platform_status;
    DROP TABLE IF EXISTS ${S}.dlvp_stock_returns;
    DROP TABLE IF EXISTS ${S}.dlvp_ratings;
    DROP TABLE IF EXISTS ${S}.dlvp_menu_sync_state;
    DROP TABLE IF EXISTS ${S}.dlvp_outbound_queue;
    DROP TABLE IF EXISTS ${S}.dlvp_provider_configs;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * N4_RET_RTG (2026-11-09)
 *
 * RET - sales-return automation on top of pos_refunds (nothing of pos_refunds
 * is changed):
 *  - ret_settings          per branch: automatic restock, default disposition, waste reasons
 *  - ret_refund_effects    ONE row per refund = the idempotency claim + what the return did
 *                          (stock, drawer snapshot). Insert-or-skip makes the automation safe to repeat.
 *  - ret_refund_lines      disposition per returned line (restock | waste | none)
 *  - ret_stock_returns     every stock movement a return caused, one per sale movement (link_id)
 *
 * RTG - ratings and reviews (SRS FR-RTG-001..011) + per-item ratings:
 *  - rtg_settings, rtg_tokens (one rating link per order), rtg_ratings (one per order),
 *    rtg_item_ratings (one per item per rating), rtg_flags, rtg_alerts
 * No sequences are created (uuid keys only), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.ret_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      auto_restock boolean NOT NULL DEFAULT true,
      default_disposition varchar(10) NOT NULL DEFAULT 'restock',
      waste_reason_codes text[] NOT NULL DEFAULT ARRAY['quality','spoiled','wrong_prep','cold','burnt','customer_complaint','foreign_object']::text[],
      none_reason_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
      block_cash_over_drawer boolean NOT NULL DEFAULT false,
      updated_at timestamptz NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      CONSTRAINT ck_ret_settings_disposition CHECK (default_disposition IN ('restock','waste','none'))
    );

    CREATE TABLE ${APP}.ret_refund_effects (
      refund_id uuid PRIMARY KEY REFERENCES ${APP}.pos_refunds(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      mode varchar(8) NOT NULL DEFAULT 'lines',
      stock_status varchar(12) NOT NULL DEFAULT 'processing',
      stock_error varchar(500) NULL,
      request jsonb NULL,
      restocked_cost numeric(18,4) NOT NULL DEFAULT 0,
      waste_cost numeric(18,4) NOT NULL DEFAULT 0,
      cash_session_id uuid NULL,
      drawer_cash_out numeric(18,4) NOT NULL DEFAULT 0,
      drawer_expected_after numeric(18,4) NULL,
      drawer_shortfall boolean NOT NULL DEFAULT false,
      attempts integer NOT NULL DEFAULT 0,
      processed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ret_effects_mode CHECK (mode IN ('lines','amount')),
      CONSTRAINT ck_ret_effects_status CHECK (stock_status IN ('processing','done','partial','none','failed'))
    );
    CREATE INDEX ix_ret_effects_open ON ${APP}.ret_refund_effects (stock_status, created_at)
      WHERE stock_status IN ('processing','failed');
    CREATE INDEX ix_ret_effects_branch ON ${APP}.ret_refund_effects (branch_id, created_at DESC);

    CREATE TABLE ${APP}.ret_refund_lines (
      refund_id uuid NOT NULL REFERENCES ${APP}.pos_refunds(id) ON DELETE RESTRICT,
      order_line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL,
      item_name varchar(150) NOT NULL,
      quantity numeric(18,4) NOT NULL,
      disposition varchar(10) NOT NULL,
      disposition_source varchar(12) NOT NULL DEFAULT 'default',
      stock_cost numeric(18,4) NOT NULL DEFAULT 0,
      note varchar(200) NULL,
      PRIMARY KEY (refund_id, order_line_id),
      CONSTRAINT ck_ret_lines_disposition CHECK (disposition IN ('restock','waste','none')),
      CONSTRAINT ck_ret_lines_source CHECK (disposition_source IN ('explicit','request','reason','default','amount'))
    );

    CREATE TABLE ${APP}.ret_stock_returns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      refund_id uuid NOT NULL REFERENCES ${APP}.pos_refunds(id) ON DELETE RESTRICT,
      order_line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      link_id uuid NOT NULL REFERENCES ${APP}.pos_line_stock_movements(id) ON DELETE RESTRICT,
      inventory_item_id uuid NOT NULL,
      warehouse_id uuid NOT NULL,
      qty numeric(18,4) NOT NULL,
      mode varchar(12) NOT NULL,
      source_movement_id uuid NOT NULL,
      movement_id uuid NULL,
      cost numeric(18,4) NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ret_stock_mode CHECK (mode IN ('reversal','adjustment')),
      CONSTRAINT ux_ret_stock_refund_link UNIQUE (refund_id, link_id)
    );
    CREATE INDEX ix_ret_stock_link ON ${APP}.ret_stock_returns (link_id);
    CREATE INDEX ix_ret_stock_line ON ${APP}.ret_stock_returns (order_line_id);

    CREATE TABLE ${APP}.rtg_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT true,
      token_valid_days integer NOT NULL DEFAULT 7,
      auto_link_enabled boolean NOT NULL DEFAULT true,
      low_threshold integer NOT NULL DEFAULT 2,
      item_low_threshold integer NOT NULL DEFAULT 2,
      alert_enabled boolean NOT NULL DEFAULT true,
      fraud_max_attempts integer NOT NULL DEFAULT 3,
      fraud_window_minutes integer NOT NULL DEFAULT 60,
      dispatch_enabled boolean NOT NULL DEFAULT false,
      dispatch_delay_minutes integer NOT NULL DEFAULT 10,
      updated_at timestamptz NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      CONSTRAINT ck_rtg_settings_days CHECK (token_valid_days BETWEEN 1 AND 90),
      CONSTRAINT ck_rtg_settings_low CHECK (low_threshold BETWEEN 1 AND 4 AND item_low_threshold BETWEEN 1 AND 4),
      CONSTRAINT ck_rtg_settings_fraud CHECK (fraud_max_attempts BETWEEN 1 AND 50 AND fraud_window_minutes BETWEEN 1 AND 1440),
      CONSTRAINT ck_rtg_settings_delay CHECK (dispatch_delay_minutes BETWEEN 0 AND 1440)
    );

    CREATE TABLE ${APP}.rtg_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      token varchar(40) NOT NULL,
      qr_payload_url varchar(300) NOT NULL,
      expires_at timestamptz NOT NULL,
      delivery_channel varchar(10) NULL,
      dispatch_status varchar(10) NOT NULL DEFAULT 'none',
      dispatched_at timestamptz NULL,
      opened_count integer NOT NULL DEFAULT 0,
      first_opened_at timestamptz NULL,
      used_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rtg_tokens_dispatch CHECK (dispatch_status IN ('none','pending','sent','failed','skipped'))
    );
    CREATE UNIQUE INDEX ux_rtg_tokens_order ON ${APP}.rtg_tokens (order_id);
    CREATE UNIQUE INDEX ux_rtg_tokens_token ON ${APP}.rtg_tokens (token);
    CREATE INDEX ix_rtg_tokens_dispatch ON ${APP}.rtg_tokens (created_at) WHERE dispatch_status = 'pending';

    CREATE TABLE ${APP}.rtg_ratings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      token_id uuid NULL REFERENCES ${APP}.rtg_tokens(id) ON DELETE SET NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE SET NULL,
      waiter_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      order_type varchar(20) NULL,
      source_channel varchar(30) NOT NULL,
      external_ref varchar(100) NULL,
      external_order_ref varchar(100) NULL,
      verified_purchase boolean NOT NULL DEFAULT false,
      overall_rating smallint NOT NULL,
      food_rating smallint NULL,
      service_rating smallint NULL,
      ambiance_rating smallint NULL,
      waiter_rating smallint NULL,
      comment varchar(1000) NULL,
      customer_name varchar(150) NULL,
      customer_phone varchar(20) NULL,
      customer_email varchar(150) NULL,
      status varchar(12) NOT NULL DEFAULT 'published',
      fraud_score integer NOT NULL DEFAULT 0,
      ip_address varchar(64) NULL,
      device_fingerprint varchar(100) NULL,
      moderation_reason varchar(300) NULL,
      moderated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      moderated_at timestamptz NULL,
      response_text varchar(1000) NULL,
      responded_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      responded_at timestamptz NULL,
      entered_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      rated_at timestamptz NOT NULL DEFAULT now(),
      server_received_at timestamptz NOT NULL DEFAULT now(),
      submitted_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rtg_overall CHECK (overall_rating BETWEEN 1 AND 5),
      CONSTRAINT ck_rtg_axes CHECK (
        (food_rating IS NULL OR food_rating BETWEEN 1 AND 5)
        AND (service_rating IS NULL OR service_rating BETWEEN 1 AND 5)
        AND (ambiance_rating IS NULL OR ambiance_rating BETWEEN 1 AND 5)
        AND (waiter_rating IS NULL OR waiter_rating BETWEEN 1 AND 5)
      ),
      CONSTRAINT ck_rtg_status CHECK (status IN ('published','flagged','hidden','removed_soft'))
    );
    CREATE UNIQUE INDEX ux_rtg_ratings_order ON ${APP}.rtg_ratings (order_id) WHERE order_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_rtg_ratings_external ON ${APP}.rtg_ratings (source_channel, external_ref) WHERE external_ref IS NOT NULL;
    CREATE INDEX ix_rtg_ratings_branch ON ${APP}.rtg_ratings (branch_id, server_received_at DESC);
    CREATE INDEX ix_rtg_ratings_status ON ${APP}.rtg_ratings (status, server_received_at DESC);
    CREATE INDEX ix_rtg_ratings_ip ON ${APP}.rtg_ratings (ip_address, server_received_at) WHERE ip_address IS NOT NULL;
    CREATE INDEX ix_rtg_ratings_fp ON ${APP}.rtg_ratings (device_fingerprint, server_received_at) WHERE device_fingerprint IS NOT NULL;
    CREATE INDEX ix_rtg_ratings_waiter ON ${APP}.rtg_ratings (waiter_user_id, server_received_at DESC) WHERE waiter_user_id IS NOT NULL;
    CREATE INDEX ix_rtg_ratings_customer ON ${APP}.rtg_ratings (customer_id) WHERE customer_id IS NOT NULL;

    CREATE TABLE ${APP}.rtg_item_ratings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rating_id uuid NOT NULL REFERENCES ${APP}.rtg_ratings(id) ON DELETE CASCADE,
      item_id uuid NULL REFERENCES ${APP}.mnu_items(id) ON DELETE SET NULL,
      item_name varchar(150) NOT NULL,
      external_item_ref varchar(100) NULL,
      order_line_id uuid NULL,
      rating smallint NOT NULL,
      comment varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rtg_item_rating CHECK (rating BETWEEN 1 AND 5)
    );
    CREATE UNIQUE INDEX ux_rtg_item_ratings_item ON ${APP}.rtg_item_ratings (rating_id, item_id) WHERE item_id IS NOT NULL;
    CREATE INDEX ix_rtg_item_ratings_item ON ${APP}.rtg_item_ratings (item_id, created_at DESC) WHERE item_id IS NOT NULL;
    CREATE INDEX ix_rtg_item_ratings_rating ON ${APP}.rtg_item_ratings (rating_id);

    CREATE TABLE ${APP}.rtg_flags (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rating_id uuid NOT NULL REFERENCES ${APP}.rtg_ratings(id) ON DELETE CASCADE,
      flag_reason varchar(60) NOT NULL,
      detail varchar(300) NULL,
      review_status varchar(15) NOT NULL DEFAULT 'pending',
      reviewed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      reviewed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rtg_flags_review CHECK (review_status IN ('pending','confirmed_ok','confirmed_fake'))
    );
    CREATE INDEX ix_rtg_flags_rating ON ${APP}.rtg_flags (rating_id);
    CREATE INDEX ix_rtg_flags_pending ON ${APP}.rtg_flags (created_at) WHERE review_status = 'pending';

    CREATE TABLE ${APP}.rtg_alerts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rating_id uuid NOT NULL REFERENCES ${APP}.rtg_ratings(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      kind varchar(10) NOT NULL,
      severity varchar(10) NOT NULL DEFAULT 'critical',
      lowest_axis varchar(20) NULL,
      summary varchar(300) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rtg_alerts_kind CHECK (kind IN ('overall','item')),
      CONSTRAINT ux_rtg_alerts_rating_kind UNIQUE (rating_id, kind)
    );
    CREATE INDEX ix_rtg_alerts_branch ON ${APP}.rtg_alerts (branch_id, created_at DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.rtg_alerts;
    DROP TABLE IF EXISTS ${APP}.rtg_flags;
    DROP TABLE IF EXISTS ${APP}.rtg_item_ratings;
    DROP TABLE IF EXISTS ${APP}.rtg_ratings;
    DROP TABLE IF EXISTS ${APP}.rtg_tokens;
    DROP TABLE IF EXISTS ${APP}.rtg_settings;
    DROP TABLE IF EXISTS ${APP}.ret_stock_returns;
    DROP TABLE IF EXISTS ${APP}.ret_refund_lines;
    DROP TABLE IF EXISTS ${APP}.ret_refund_effects;
    DROP TABLE IF EXISTS ${APP}.ret_settings;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * C1_DRC (2026-11-05): the public customer API (direct channels) and the
 * table service-call catalog.
 *
 * drc_*  customer side: per-branch online settings (COD cap, POS bridge),
 *        OTP codes, customer/guest sessions, carts, orders (+lines, payments),
 *        favourites, SEO meta, reservations.
 * drc_service_* the table "what do you need?" catalog, ring settings, the
 *        qty lines of a service request and the ring state.
 * pos_orders.source_channel (additive, nullable): 'web' | 'app' for the
 *        orders the customer placed himself.
 *
 * No sequences are created (uuid keys only), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_orders ADD COLUMN IF NOT EXISTS source_channel varchar(10) NULL;

    CREATE TABLE ${APP}.drc_branch_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      online_enabled boolean NOT NULL DEFAULT false,
      accept_delivery boolean NOT NULL DEFAULT true,
      accept_pickup boolean NOT NULL DEFAULT true,
      accept_dine_in boolean NOT NULL DEFAULT false,
      accept_scheduled boolean NOT NULL DEFAULT true,
      min_prep_minutes integer NOT NULL DEFAULT 30,
      schedule_max_days integer NOT NULL DEFAULT 7,
      cod_enabled boolean NOT NULL DEFAULT true,
      cod_max_amount numeric(18,4) NULL,
      online_payment_enabled boolean NOT NULL DEFAULT false,
      guest_checkout_enabled boolean NOT NULL DEFAULT true,
      require_allergen_ack boolean NOT NULL DEFAULT false,
      allergen_notice jsonb NULL,
      pos_terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE SET NULL,
      pos_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      auto_send_to_kitchen boolean NOT NULL DEFAULT true,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_drc_settings_cod CHECK (cod_max_amount IS NULL OR cod_max_amount >= 0),
      CONSTRAINT ck_drc_settings_prep CHECK (min_prep_minutes BETWEEN 0 AND 1440),
      CONSTRAINT ck_drc_settings_days CHECK (schedule_max_days BETWEEN 1 AND 60)
    );

    CREATE TABLE ${APP}.drc_otp_codes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      phone varchar(20) NOT NULL,
      code_hash varchar(64) NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz NULL,
      ip varchar(60) NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_drc_otp_phone ON ${APP}.drc_otp_codes (phone, created_at DESC);

    CREATE TABLE ${APP}.drc_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind varchar(10) NOT NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE CASCADE,
      channel varchar(5) NOT NULL DEFAULT 'web',
      device_id varchar(64) NULL,
      access_hash varchar(64) NOT NULL,
      access_expires_at timestamptz NOT NULL,
      refresh_hash varchar(64) NULL,
      expires_at timestamptz NOT NULL,
      ip varchar(60) NULL,
      revoked_at timestamptz NULL,
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_sessions_kind CHECK (kind IN ('guest','customer')),
      CONSTRAINT ck_drc_sessions_channel CHECK (channel IN ('web','app')),
      CONSTRAINT ck_drc_sessions_customer CHECK (kind = 'guest' OR customer_id IS NOT NULL)
    );
    CREATE UNIQUE INDEX ux_drc_sessions_access ON ${APP}.drc_sessions (access_hash);
    CREATE UNIQUE INDEX ux_drc_sessions_refresh ON ${APP}.drc_sessions (refresh_hash) WHERE refresh_hash IS NOT NULL;
    CREATE INDEX ix_drc_sessions_customer ON ${APP}.drc_sessions (customer_id) WHERE revoked_at IS NULL;

    CREATE TABLE ${APP}.drc_carts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      session_id uuid NOT NULL REFERENCES ${APP}.drc_sessions(id) ON DELETE CASCADE,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      order_type varchar(10) NOT NULL DEFAULT 'delivery',
      address_id uuid NULL REFERENCES ${APP}.crm_customer_addresses(id) ON DELETE SET NULL,
      address jsonb NULL,
      scheduled_for timestamptz NULL,
      coupon_code varchar(60) NULL,
      notes varchar(300) NULL,
      status varchar(10) NOT NULL DEFAULT 'open',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_carts_type CHECK (order_type IN ('delivery','pickup','dine_in')),
      CONSTRAINT ck_drc_carts_status CHECK (status IN ('open','converted','abandoned'))
    );
    CREATE UNIQUE INDEX ux_drc_carts_open ON ${APP}.drc_carts (session_id) WHERE status = 'open';

    CREATE TABLE ${APP}.drc_cart_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cart_id uuid NOT NULL REFERENCES ${APP}.drc_carts(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      quantity numeric(18,3) NOT NULL,
      modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
      notes varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_cart_lines_qty CHECK (quantity > 0)
    );
    CREATE INDEX ix_drc_cart_lines_cart ON ${APP}.drc_cart_lines (cart_id);

    CREATE TABLE ${APP}.drc_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_no varchar(20) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      session_id uuid NULL REFERENCES ${APP}.drc_sessions(id) ON DELETE SET NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE SET NULL,
      guest_name varchar(150) NULL,
      guest_phone varchar(20) NULL,
      channel varchar(5) NOT NULL,
      order_type varchar(10) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'placed',
      scheduled_for timestamptz NULL,
      delivery_address jsonb NULL,
      delivery_zone_id uuid NULL,
      eta_minutes integer NULL,
      currency_code varchar(3) NOT NULL,
      subtotal numeric(18,4) NOT NULL,
      discount_total numeric(18,4) NOT NULL DEFAULT 0,
      delivery_fee numeric(18,4) NOT NULL DEFAULT 0,
      total numeric(18,4) NOT NULL,
      quote jsonb NOT NULL,
      coupon_code varchar(60) NULL,
      payment_method varchar(10) NOT NULL,
      payment_status varchar(15) NOT NULL,
      notes varchar(300) NULL,
      allergen_ack boolean NOT NULL DEFAULT false,
      idempotency_key varchar(64) NOT NULL,
      tracker_token varchar(40) NOT NULL,
      pos_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE SET NULL,
      pos_attempts integer NOT NULL DEFAULT 0,
      pos_error varchar(300) NULL,
      pos_claimed_at timestamptz NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(200) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_orders_channel CHECK (channel IN ('web','app')),
      CONSTRAINT ck_drc_orders_type CHECK (order_type IN ('delivery','pickup','dine_in')),
      CONSTRAINT ck_drc_orders_status CHECK (status IN
        ('pending_payment','placed','cancelled','rejected','payment_failed')),
      CONSTRAINT ck_drc_orders_method CHECK (payment_method IN ('cod','online')),
      CONSTRAINT ck_drc_orders_pay CHECK (payment_status IN
        ('cod_due','pending','paid','failed','refunded','cod_collected'))
    );
    CREATE UNIQUE INDEX ux_drc_orders_no ON ${APP}.drc_orders (order_no);
    CREATE UNIQUE INDEX ux_drc_orders_idem ON ${APP}.drc_orders (session_id, idempotency_key) WHERE session_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_drc_orders_tracker ON ${APP}.drc_orders (tracker_token);
    CREATE INDEX ix_drc_orders_customer ON ${APP}.drc_orders (customer_id, created_at DESC);
    CREATE INDEX ix_drc_orders_branch ON ${APP}.drc_orders (branch_id, status, created_at DESC);
    CREATE INDEX ix_drc_orders_unlinked ON ${APP}.drc_orders (created_at) WHERE pos_order_id IS NULL AND status = 'placed';

    CREATE TABLE ${APP}.drc_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.drc_orders(id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      name varchar(150) NOT NULL,
      names jsonb NULL,
      quantity numeric(18,3) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      modifiers_total numeric(18,4) NOT NULL DEFAULT 0,
      modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
      line_total numeric(18,4) NOT NULL,
      notes varchar(300) NULL,
      CONSTRAINT ux_drc_order_lines_no UNIQUE (order_id, line_no)
    );

    CREATE TABLE ${APP}.drc_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.drc_orders(id) ON DELETE CASCADE,
      method varchar(10) NOT NULL,
      kind varchar(10) NOT NULL DEFAULT 'charge',
      amount numeric(18,4) NOT NULL,
      currency_code varchar(3) NOT NULL,
      status varchar(12) NOT NULL,
      gateway varchar(30) NULL,
      gateway_ref varchar(100) NULL,
      error_code varchar(60) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_payments_kind CHECK (kind IN ('charge','refund'))
    );
    CREATE INDEX ix_drc_payments_order ON ${APP}.drc_payments (order_id);

    CREATE TABLE ${APP}.drc_favorites (
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (customer_id, item_id)
    );

    CREATE TABLE ${APP}.drc_seo_meta (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(10) NOT NULL,
      entity_id uuid NOT NULL,
      locale varchar(5) NOT NULL,
      title varchar(70) NULL,
      description varchar(170) NULL,
      slug varchar(120) NULL,
      keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
      noindex boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      CONSTRAINT ck_drc_seo_type CHECK (entity_type IN ('branch','category','item')),
      CONSTRAINT ux_drc_seo UNIQUE (entity_type, entity_id, locale)
    );

    CREATE TABLE ${APP}.drc_reservation_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT false,
      slot_minutes integer NOT NULL DEFAULT 30,
      duration_minutes integer NOT NULL DEFAULT 90,
      open_time time NOT NULL DEFAULT '10:00',
      close_time time NOT NULL DEFAULT '23:00',
      max_party_size integer NOT NULL DEFAULT 12,
      advance_days integer NOT NULL DEFAULT 30,
      min_notice_minutes integer NOT NULL DEFAULT 60,
      capacity_percent integer NOT NULL DEFAULT 80,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_drc_rsv_slot CHECK (slot_minutes BETWEEN 5 AND 240),
      CONSTRAINT ck_drc_rsv_duration CHECK (duration_minutes BETWEEN 15 AND 480),
      CONSTRAINT ck_drc_rsv_pct CHECK (capacity_percent BETWEEN 1 AND 100)
    );

    CREATE TABLE ${APP}.drc_reservations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(12) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      session_id uuid NULL REFERENCES ${APP}.drc_sessions(id) ON DELETE SET NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE SET NULL,
      guest_name varchar(150) NOT NULL,
      guest_phone varchar(20) NOT NULL,
      party_size integer NOT NULL,
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL,
      table_id uuid NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE SET NULL,
      status varchar(10) NOT NULL DEFAULT 'booked',
      notes varchar(300) NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(200) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_rsv_party CHECK (party_size BETWEEN 1 AND 200),
      CONSTRAINT ck_drc_rsv_status CHECK (status IN ('booked','cancelled','seated','no_show','completed')),
      CONSTRAINT ck_drc_rsv_range CHECK (ends_at > starts_at)
    );
    CREATE UNIQUE INDEX ux_drc_reservations_code ON ${APP}.drc_reservations (code);
    CREATE INDEX ix_drc_reservations_branch ON ${APP}.drc_reservations (branch_id, starts_at) WHERE status = 'booked';

    CREATE TABLE ${APP}.drc_service_catalog (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      code varchar(40) NOT NULL,
      names jsonb NOT NULL,
      icon_key varchar(40) NULL,
      group_key varchar(40) NULL,
      default_qty integer NOT NULL DEFAULT 1,
      max_qty integer NOT NULL DEFAULT 10,
      sort_order integer NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_drc_svc_qty CHECK (default_qty >= 1 AND max_qty >= default_qty AND max_qty <= 99)
    );
    CREATE UNIQUE INDEX ux_drc_service_catalog_code ON ${APP}.drc_service_catalog (branch_id, lower(code));

    CREATE TABLE ${APP}.drc_service_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      ring_interval_seconds integer NOT NULL DEFAULT 15,
      escalate_after_seconds integer NOT NULL DEFAULT 60,
      max_rings integer NOT NULL DEFAULT 40,
      allow_note boolean NOT NULL DEFAULT true,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_drc_svcset_ring CHECK (ring_interval_seconds BETWEEN 5 AND 600),
      CONSTRAINT ck_drc_svcset_esc CHECK (escalate_after_seconds BETWEEN 10 AND 3600),
      CONSTRAINT ck_drc_svcset_max CHECK (max_rings BETWEEN 1 AND 500)
    );

    CREATE TABLE ${APP}.drc_service_call_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      request_id uuid NOT NULL REFERENCES ${APP}.qr_service_requests(id) ON DELETE CASCADE,
      catalog_id uuid NULL REFERENCES ${APP}.drc_service_catalog(id) ON DELETE SET NULL,
      code varchar(40) NOT NULL,
      names jsonb NOT NULL,
      icon_key varchar(40) NULL,
      quantity integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_svcline_qty CHECK (quantity >= 1),
      CONSTRAINT ux_drc_svcline UNIQUE (request_id, code)
    );

    CREATE TABLE ${APP}.drc_service_call_state (
      request_id uuid PRIMARY KEY REFERENCES ${APP}.qr_service_requests(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      ring_count integer NOT NULL DEFAULT 0,
      last_ring_at timestamptz NULL,
      ring_stopped boolean NOT NULL DEFAULT false
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.drc_service_call_state;
    DROP TABLE IF EXISTS ${APP}.drc_service_call_lines;
    DROP TABLE IF EXISTS ${APP}.drc_service_settings;
    DROP TABLE IF EXISTS ${APP}.drc_service_catalog;
    DROP TABLE IF EXISTS ${APP}.drc_reservations;
    DROP TABLE IF EXISTS ${APP}.drc_reservation_settings;
    DROP TABLE IF EXISTS ${APP}.drc_seo_meta;
    DROP TABLE IF EXISTS ${APP}.drc_favorites;
    DROP TABLE IF EXISTS ${APP}.drc_payments;
    DROP TABLE IF EXISTS ${APP}.drc_order_lines;
    DROP TABLE IF EXISTS ${APP}.drc_orders;
    DROP TABLE IF EXISTS ${APP}.drc_cart_lines;
    DROP TABLE IF EXISTS ${APP}.drc_carts;
    DROP TABLE IF EXISTS ${APP}.drc_sessions;
    DROP TABLE IF EXISTS ${APP}.drc_otp_codes;
    DROP TABLE IF EXISTS ${APP}.drc_branch_settings;
    ALTER TABLE ${APP}.pos_orders DROP COLUMN IF EXISTS source_channel;
  `);
}

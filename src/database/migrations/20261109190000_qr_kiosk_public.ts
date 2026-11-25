import type { Knex } from 'knex';

const APP = 'app';

/*
 * Q1_QR_KIOSK (2026-11-09): empty-table QR sessions, public menu visit
 * counters, and the self-order kiosk.
 *
 * - pos_terminals.kind ('pos' | 'kiosk') + card_device_ref: the kiosk is a POS
 *   terminal of kind kiosk (identified by X-Device-Token) and may point at its
 *   card reader.
 * - qr_settings.kiosk_*: accepted payments, idle seconds, the POS terminal /
 *   employee the kiosk orders are created as, the card terminal provider.
 * - qr_menu_visits: one counter row per branch + day + source (?src=).
 * - qr_kiosk_orders: the kiosk order and its payment state; the real order
 *   lives in pos_orders (source_channel = 'kiosk').
 *
 * qr_table_sessions needs no change: order_id was already nullable (a session
 * of an empty table has no order yet). No sequences are created (uuid keys).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_terminals
      ADD COLUMN IF NOT EXISTS kind varchar(10) NOT NULL DEFAULT 'pos',
      ADD COLUMN IF NOT EXISTS card_device_ref varchar(100) NULL;
    ALTER TABLE ${APP}.pos_terminals
      ADD CONSTRAINT ck_pos_terminals_kind CHECK (kind IN ('pos','kiosk'));

    ALTER TABLE ${APP}.qr_settings
      ADD COLUMN IF NOT EXISTS kiosk_payments jsonb NOT NULL DEFAULT '["card"]'::jsonb,
      ADD COLUMN IF NOT EXISTS kiosk_idle_seconds integer NOT NULL DEFAULT 60,
      ADD COLUMN IF NOT EXISTS kiosk_pos_terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS kiosk_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS kiosk_card_provider varchar(12) NOT NULL DEFAULT 'disabled',
      ADD COLUMN IF NOT EXISTS kiosk_card_connector_code varchar(60) NULL;
    ALTER TABLE ${APP}.qr_settings
      ADD CONSTRAINT ck_qr_settings_kiosk_idle CHECK (kiosk_idle_seconds BETWEEN 30 AND 600),
      ADD CONSTRAINT ck_qr_settings_kiosk_payments CHECK (
        jsonb_typeof(kiosk_payments) = 'array'
        AND jsonb_array_length(kiosk_payments) BETWEEN 1 AND 2
        AND kiosk_payments <@ '["card","counter"]'::jsonb
      ),
      ADD CONSTRAINT ck_qr_settings_kiosk_provider CHECK (
        kiosk_card_provider IN ('disabled','mock','connector')
      );

    CREATE TABLE ${APP}.qr_menu_visits (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      day date NOT NULL,
      src varchar(12) NOT NULL,
      visits integer NOT NULL DEFAULT 0,
      PRIMARY KEY (branch_id, day, src)
    );

    CREATE TABLE ${APP}.qr_kiosk_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      pos_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE SET NULL,
      pos_terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE SET NULL,
      pos_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      daily_no integer NULL,
      order_type varchar(10) NOT NULL,
      customer_name varchar(60) NULL,
      payment_method varchar(10) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'awaiting_payment',
      amount numeric(18,4) NULL,
      currency_code varchar(3) NULL,
      card_provider varchar(12) NULL,
      card_ref varchar(100) NULL,
      card_txn_ref varchar(100) NULL,
      card_auth_code varchar(30) NULL,
      card_checked_at timestamptz NULL,
      card_attempts integer NOT NULL DEFAULT 0,
      attempt_started_at timestamptz NOT NULL DEFAULT now(),
      decline_reason varchar(100) NULL,
      cancel_reason varchar(120) NULL,
      lines jsonb NOT NULL DEFAULT '[]'::jsonb,
      idempotency_key varchar(64) NULL,
      paid_at timestamptz NULL,
      kitchen_sent_at timestamptz NULL,
      payment_recorded_at timestamptz NULL,
      pos_error varchar(500) NULL,
      pos_attempts integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qr_kiosk_orders_status CHECK (
        status IN ('awaiting_payment','confirmed','payment_declined','cancelled')
      ),
      CONSTRAINT ck_qr_kiosk_orders_payment CHECK (payment_method IN ('card','counter')),
      CONSTRAINT ck_qr_kiosk_orders_type CHECK (order_type IN ('dine_in','takeaway'))
    );
    CREATE INDEX ix_qr_kiosk_orders_branch ON ${APP}.qr_kiosk_orders (branch_id, status, created_at DESC);
    CREATE INDEX ix_qr_kiosk_orders_open ON ${APP}.qr_kiosk_orders (status, created_at)
      WHERE status IN ('awaiting_payment','confirmed');
    CREATE INDEX ix_qr_kiosk_orders_pos ON ${APP}.qr_kiosk_orders (pos_order_id);
    CREATE UNIQUE INDEX ux_qr_kiosk_orders_idem
      ON ${APP}.qr_kiosk_orders (terminal_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.qr_kiosk_orders;
    DROP TABLE IF EXISTS ${APP}.qr_menu_visits;

    ALTER TABLE ${APP}.qr_settings
      DROP CONSTRAINT IF EXISTS ck_qr_settings_kiosk_idle,
      DROP CONSTRAINT IF EXISTS ck_qr_settings_kiosk_payments,
      DROP CONSTRAINT IF EXISTS ck_qr_settings_kiosk_provider,
      DROP COLUMN IF EXISTS kiosk_payments,
      DROP COLUMN IF EXISTS kiosk_idle_seconds,
      DROP COLUMN IF EXISTS kiosk_pos_terminal_id,
      DROP COLUMN IF EXISTS kiosk_user_id,
      DROP COLUMN IF EXISTS kiosk_card_provider,
      DROP COLUMN IF EXISTS kiosk_card_connector_code;

    ALTER TABLE ${APP}.pos_terminals
      DROP CONSTRAINT IF EXISTS ck_pos_terminals_kind,
      DROP COLUMN IF EXISTS card_device_ref,
      DROP COLUMN IF EXISTS kind;
  `);
}

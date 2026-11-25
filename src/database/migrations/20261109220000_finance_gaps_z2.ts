import type { Knex } from 'knex';

const S = 'app';

/*
 * Z2_FIN (2026-11-09) - finance gaps. Additive only.
 *
 * - bnk_account_transfers: realized exchange gain / loss of a cross-currency
 *   transfer (rates, base amounts and the signed difference are kept).
 * - chq_issued_cheques / pur_invoice_payments: a bounced cheque reopens the
 *   supplier invoices it paid (allocation cuts + a restoring journal entry).
 * - chq_alert_log: e-mail channel outcome of a cheque alert.
 * - pur_idempotency_keys: complete idempotency (replay, in-flight recovery,
 *   expiry) for supplier payments.
 * - org_settings + org_period_closures + org_period_adjustments:
 *   hierarchical period close (BR-ORG-13 / BR-ORG-14, FR-ORG-016).
 * - ntf_channel_settings / ntf_push_devices / ntf_deliveries: real e-mail and
 *   push (FCM / APNs) delivery of notifications, disabled until configured.
 * Keys are uuid, so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    /* ------------------------- transfers: FX gain / loss ------------------ */
    ALTER TABLE ${S}.bnk_account_transfers
      ADD COLUMN fx_base_currency varchar(3) NULL,
      ADD COLUMN fx_from_rate numeric(18,8) NULL,
      ADD COLUMN fx_to_rate numeric(18,8) NULL,
      ADD COLUMN fx_base_from numeric(18,4) NULL,
      ADD COLUMN fx_base_to numeric(18,4) NULL,
      ADD COLUMN fx_gain_loss numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN fx_is_stale boolean NOT NULL DEFAULT false;

    /* ------------------- cheque bounce reopens invoices ------------------- */
    ALTER TABLE ${S}.chq_issued_cheques
      ADD COLUMN reopen_mode varchar(10) NULL,
      ADD COLUMN reopen_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      ADD COLUMN reopen_cuts jsonb NULL,
      ADD COLUMN reopened_at timestamptz NULL,
      ADD COLUMN repay_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      ADD CONSTRAINT ck_chq_reopen_mode CHECK (reopen_mode IS NULL OR reopen_mode IN ('reopen','park'));

    ALTER TABLE ${S}.pur_invoice_payments
      ADD COLUMN void_reason varchar(300) NULL,
      ADD COLUMN bounce_cheque_id uuid NULL REFERENCES ${S}.chq_issued_cheques(id) ON DELETE SET NULL,
      ADD COLUMN bounce_open boolean NOT NULL DEFAULT false;
    CREATE INDEX ix_pur_inv_pay_bounce ON ${S}.pur_invoice_payments (cash_voucher_id)
      WHERE bounce_open = true;

    /* ------------------------ cheque alerts: e-mail ----------------------- */
    ALTER TABLE ${S}.chq_alert_log
      ADD COLUMN notification_id uuid NULL,
      ADD COLUMN channels varchar(30) NOT NULL DEFAULT 'in_app',
      ADD COLUMN email_status varchar(20) NULL,
      ADD COLUMN email_error varchar(300) NULL;

    /* ------------------------- idempotency (PUR) -------------------------- */
    ALTER TABLE ${S}.pur_idempotency_keys
      ADD COLUMN http_status smallint NULL,
      ADD COLUMN started_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN completed_at timestamptz NULL,
      ADD COLUMN expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
      ADD COLUMN result_ref uuid NULL;
    UPDATE ${S}.pur_idempotency_keys
       SET completed_at = created_at, started_at = created_at
     WHERE response IS NOT NULL;
    CREATE INDEX ix_pur_idem_expires ON ${S}.pur_idempotency_keys (expires_at);

    /* ------------------------ hierarchical period close ------------------- */
    ALTER TABLE ${S}.org_settings
      ADD COLUMN hierarchical_close_enforced boolean NOT NULL DEFAULT true,
      ADD COLUMN period_reopen_max_days integer NOT NULL DEFAULT 14,
      ADD CONSTRAINT ck_org_settings_reopen_days CHECK (period_reopen_max_days BETWEEN 1 AND 365);

    CREATE TABLE ${S}.org_period_closures (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      period_id uuid NOT NULL REFERENCES ${S}.acc_periods(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      status varchar(10) NOT NULL DEFAULT 'open',
      closed_at timestamptz NULL,
      closed_by uuid NULL,
      close_note varchar(500) NULL,
      pending_overridden boolean NOT NULL DEFAULT false,
      reopened_at timestamptz NULL,
      reopened_by uuid NULL,
      reopen_reason varchar(500) NULL,
      reopen_expected_close_date date NULL,
      reopen_count integer NOT NULL DEFAULT 0,
      window_no integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_org_period_closure UNIQUE (period_id, branch_id),
      CONSTRAINT ck_org_period_closure_status CHECK (status IN ('open','closed','reopened'))
    );
    CREATE INDEX ix_org_period_closure_branch ON ${S}.org_period_closures (branch_id, status);
    CREATE INDEX ix_org_period_closure_status ON ${S}.org_period_closures (status, reopen_expected_close_date);

    CREATE TABLE ${S}.org_period_adjustments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      closure_id uuid NOT NULL REFERENCES ${S}.org_period_closures(id) ON DELETE CASCADE,
      period_id uuid NOT NULL REFERENCES ${S}.acc_periods(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      window_no integer NOT NULL,
      window_from timestamptz NOT NULL,
      window_to timestamptz NOT NULL,
      entry_id uuid NOT NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      entry_number varchar(40) NOT NULL,
      entry_date date NOT NULL,
      entry_type varchar(20) NOT NULL,
      description varchar(500) NULL,
      total_amount numeric(18,4) NOT NULL,
      entry_created_by uuid NULL,
      entry_created_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_org_period_adjustment UNIQUE (closure_id, window_no, entry_id)
    );
    CREATE INDEX ix_org_period_adj_closure ON ${S}.org_period_adjustments (closure_id, window_no);

    /* ----------------------- notifications: email + push ------------------ */
    CREATE TABLE ${S}.ntf_channel_settings (
      channel varchar(10) PRIMARY KEY,
      is_enabled boolean NOT NULL DEFAULT false,
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      secret_encrypted text NULL,
      secret_last4 varchar(8) NULL,
      last_test_at timestamptz NULL,
      last_test_ok boolean NULL,
      last_test_error varchar(500) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ntf_channel CHECK (channel IN ('email','fcm','apns'))
    );
    INSERT INTO ${S}.ntf_channel_settings (channel, is_enabled) VALUES ('email', true), ('fcm', false), ('apns', false);

    CREATE TABLE ${S}.ntf_push_devices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES ${S}.sec_users(id) ON DELETE CASCADE,
      platform varchar(10) NOT NULL,
      provider varchar(10) NOT NULL,
      token text NOT NULL,
      app_id varchar(150) NULL,
      device_label varchar(100) NULL,
      is_active boolean NOT NULL DEFAULT true,
      last_error varchar(300) NULL,
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_ntf_device_platform CHECK (platform IN ('android','ios','web')),
      CONSTRAINT ck_ntf_device_provider CHECK (provider IN ('fcm','apns')),
      CONSTRAINT uq_ntf_device_token UNIQUE (token)
    );
    CREATE INDEX ix_ntf_devices_user ON ${S}.ntf_push_devices (user_id) WHERE is_active = true;

    CREATE TABLE ${S}.ntf_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      notification_id uuid NOT NULL REFERENCES ${S}.ntf_notifications(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES ${S}.sec_users(id) ON DELETE CASCADE,
      channel varchar(10) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      last_error varchar(500) NULL,
      provider varchar(20) NULL,
      provider_ref varchar(200) NULL,
      detail jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      sent_at timestamptz NULL,
      CONSTRAINT uq_ntf_delivery UNIQUE (notification_id, user_id, channel),
      CONSTRAINT ck_ntf_delivery_channel CHECK (channel IN ('email','push')),
      CONSTRAINT ck_ntf_delivery_status CHECK (status IN ('pending','sent','failed','skipped','dead'))
    );
    CREATE INDEX ix_ntf_deliveries_due ON ${S}.ntf_deliveries (next_attempt_at)
      WHERE status IN ('pending','failed');
    CREATE INDEX ix_ntf_deliveries_notification ON ${S}.ntf_deliveries (notification_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.ntf_deliveries;
    DROP TABLE IF EXISTS ${S}.ntf_push_devices;
    DROP TABLE IF EXISTS ${S}.ntf_channel_settings;

    DROP TABLE IF EXISTS ${S}.org_period_adjustments;
    DROP TABLE IF EXISTS ${S}.org_period_closures;
    ALTER TABLE ${S}.org_settings
      DROP CONSTRAINT IF EXISTS ck_org_settings_reopen_days,
      DROP COLUMN IF EXISTS period_reopen_max_days,
      DROP COLUMN IF EXISTS hierarchical_close_enforced;

    DROP INDEX IF EXISTS ${S}.ix_pur_idem_expires;
    ALTER TABLE ${S}.pur_idempotency_keys
      DROP COLUMN IF EXISTS result_ref,
      DROP COLUMN IF EXISTS expires_at,
      DROP COLUMN IF EXISTS completed_at,
      DROP COLUMN IF EXISTS started_at,
      DROP COLUMN IF EXISTS http_status;

    ALTER TABLE ${S}.chq_alert_log
      DROP COLUMN IF EXISTS email_error,
      DROP COLUMN IF EXISTS email_status,
      DROP COLUMN IF EXISTS channels,
      DROP COLUMN IF EXISTS notification_id;

    DROP INDEX IF EXISTS ${S}.ix_pur_inv_pay_bounce;
    ALTER TABLE ${S}.pur_invoice_payments
      DROP COLUMN IF EXISTS bounce_open,
      DROP COLUMN IF EXISTS bounce_cheque_id,
      DROP COLUMN IF EXISTS void_reason;
    ALTER TABLE ${S}.chq_issued_cheques
      DROP CONSTRAINT IF EXISTS ck_chq_reopen_mode,
      DROP COLUMN IF EXISTS repay_entry_id,
      DROP COLUMN IF EXISTS reopened_at,
      DROP COLUMN IF EXISTS reopen_cuts,
      DROP COLUMN IF EXISTS reopen_entry_id,
      DROP COLUMN IF EXISTS reopen_mode;

    ALTER TABLE ${S}.bnk_account_transfers
      DROP COLUMN IF EXISTS fx_is_stale,
      DROP COLUMN IF EXISTS fx_gain_loss,
      DROP COLUMN IF EXISTS fx_base_to,
      DROP COLUMN IF EXISTS fx_base_from,
      DROP COLUMN IF EXISTS fx_to_rate,
      DROP COLUMN IF EXISTS fx_from_rate,
      DROP COLUMN IF EXISTS fx_base_currency;
  `);
}

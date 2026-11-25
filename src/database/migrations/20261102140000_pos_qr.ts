import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS QR (decisions section F, 2026-11-01): permanent table QR tokens,
 * per-occupancy table sessions, service requests (call the waiter...),
 * shared order drafts, takeaway/delivery trackers, push subscriptions,
 * staff notifications and per-branch settings.
 *
 * - qr_table_tokens: the permanent token printed on the table; it maps to
 *   the table only. The session token (qr_table_sessions) is what the guest
 *   phone uses and it changes every time the table is occupied again.
 * - qr_service_requests: one ACTIVE request per table + type + sub type
 *   (partial unique index); a repeat press only updates "since".
 * - qr_order_drafts: ONE open draft per session (all phones share it); every
 *   item carries the device id that added it.
 * - qr_order_trackers: one per order; public status page by token.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.qr_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      qr_enabled boolean NOT NULL DEFAULT true,
      hall_screen_only boolean NOT NULL DEFAULT false,
      order_mode varchar(10) NOT NULL DEFAULT 'assisted',
      escalation_minutes integer NOT NULL DEFAULT 3,
      allow_phone_entry boolean NOT NULL DEFAULT true,
      direct_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      connectivity_checked boolean NOT NULL DEFAULT false,
      connectivity_checked_at timestamptz NULL,
      connectivity_checked_by uuid NULL,
      connectivity_note varchar(300) NULL,
      pager_notice_date date NULL,
      pager_decommission_date date NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_qr_settings_mode CHECK (order_mode IN ('assisted','direct')),
      CONSTRAINT ck_qr_settings_escalation CHECK (escalation_minutes BETWEEN 1 AND 120),
      CONSTRAINT ck_qr_settings_pager CHECK (
        pager_notice_date IS NULL OR pager_decommission_date IS NULL
        OR pager_notice_date <= pager_decommission_date
      )
    );

    CREATE TABLE ${APP}.qr_table_tokens (
      table_id uuid PRIMARY KEY REFERENCES ${APP}.tbl_tables(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      token varchar(40) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      regenerated_count integer NOT NULL DEFAULT 0,
      generated_at timestamptz NOT NULL DEFAULT now(),
      generated_by uuid NULL,
      unbound_at timestamptz NULL,
      unbound_by uuid NULL
    );
    CREATE UNIQUE INDEX ux_qr_table_tokens_token ON ${APP}.qr_table_tokens (token);
    CREATE INDEX ix_qr_table_tokens_branch ON ${APP}.qr_table_tokens (branch_id);

    CREATE TABLE ${APP}.qr_section_waiters (
      section_id uuid NOT NULL REFERENCES ${APP}.tbl_sections(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (section_id, user_id)
    );
    CREATE INDEX ix_qr_section_waiters_user ON ${APP}.qr_section_waiters (user_id);

    CREATE TABLE ${APP}.qr_table_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      table_id uuid NOT NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE CASCADE,
      token varchar(40) NOT NULL,
      order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE SET NULL,
      status varchar(10) NOT NULL DEFAULT 'active',
      opened_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz NULL,
      close_reason varchar(30) NULL,
      CONSTRAINT ck_qr_sessions_status CHECK (status IN ('active','closed'))
    );
    CREATE UNIQUE INDEX ux_qr_sessions_token ON ${APP}.qr_table_sessions (token);
    CREATE UNIQUE INDEX ux_qr_sessions_active_table
      ON ${APP}.qr_table_sessions (table_id) WHERE status = 'active';
    CREATE INDEX ix_qr_sessions_branch ON ${APP}.qr_table_sessions (branch_id, status);

    CREATE TABLE ${APP}.qr_service_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      table_id uuid NOT NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE CASCADE,
      session_id uuid NOT NULL REFERENCES ${APP}.qr_table_sessions(id) ON DELETE CASCADE,
      type varchar(20) NOT NULL,
      sub_type varchar(20) NULL,
      note varchar(200) NULL,
      status varchar(15) NOT NULL DEFAULT 'pending',
      device_id varchar(64) NULL,
      press_count integer NOT NULL DEFAULT 1,
      since timestamptz NOT NULL DEFAULT now(),
      assigned_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      acknowledged_by uuid NULL,
      acknowledged_at timestamptz NULL,
      response_seconds integer NULL,
      resolved_by uuid NULL,
      resolved_at timestamptz NULL,
      escalated_at timestamptz NULL,
      is_red boolean NOT NULL DEFAULT false,
      cancel_reason varchar(30) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qr_requests_type CHECK (
        type IN ('call_waiter','order_more','bill','need_service','help_complaint')
      ),
      CONSTRAINT ck_qr_requests_sub CHECK (
        sub_type IS NULL OR (type = 'need_service' AND sub_type IN ('water','napkins','other'))
      ),
      CONSTRAINT ck_qr_requests_status CHECK (
        status IN ('pending','acknowledged','resolved','cancelled')
      )
    );
    CREATE UNIQUE INDEX ux_qr_requests_active
      ON ${APP}.qr_service_requests (table_id, type, COALESCE(sub_type, ''))
      WHERE status IN ('pending','acknowledged');
    CREATE INDEX ix_qr_requests_branch ON ${APP}.qr_service_requests (branch_id, status, created_at);
    CREATE INDEX ix_qr_requests_session ON ${APP}.qr_service_requests (session_id);
    CREATE INDEX ix_qr_requests_assigned ON ${APP}.qr_service_requests (assigned_user_id, status);

    CREATE TABLE ${APP}.qr_order_drafts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      table_id uuid NOT NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE CASCADE,
      session_id uuid NOT NULL REFERENCES ${APP}.qr_table_sessions(id) ON DELETE CASCADE,
      status varchar(12) NOT NULL DEFAULT 'open',
      mode varchar(10) NULL,
      note varchar(300) NULL,
      customer_phone varchar(20) NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE SET NULL,
      allergy_warnings jsonb NULL,
      assigned_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      submitted_at timestamptz NULL,
      converted_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE SET NULL,
      converted_by uuid NULL,
      converted_at timestamptz NULL,
      reject_reason varchar(200) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qr_drafts_status CHECK (
        status IN ('open','submitted','converting','converted','rejected','abandoned','expired')
      ),
      CONSTRAINT ck_qr_drafts_mode CHECK (mode IS NULL OR mode IN ('assisted','direct'))
    );
    CREATE UNIQUE INDEX ux_qr_drafts_open_session
      ON ${APP}.qr_order_drafts (session_id) WHERE status = 'open';
    CREATE INDEX ix_qr_drafts_branch ON ${APP}.qr_order_drafts (branch_id, status, created_at);
    CREATE INDEX ix_qr_drafts_assigned ON ${APP}.qr_order_drafts (assigned_user_id, status);

    CREATE TABLE ${APP}.qr_order_draft_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      draft_id uuid NOT NULL REFERENCES ${APP}.qr_order_drafts(id) ON DELETE CASCADE,
      device_id varchar(64) NOT NULL,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      name varchar(150) NOT NULL,
      names jsonb NULL,
      quantity numeric(18,3) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      modifiers_total numeric(18,4) NOT NULL DEFAULT 0,
      modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
      notes varchar(300) NULL,
      order_line_id uuid NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE SET NULL,
      converted_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qr_draft_items_qty CHECK (quantity > 0)
    );
    CREATE INDEX ix_qr_draft_items_draft ON ${APP}.qr_order_draft_items (draft_id);
    CREATE INDEX ix_qr_draft_items_line ON ${APP}.qr_order_draft_items (order_line_id);

    CREATE TABLE ${APP}.qr_order_trackers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      token varchar(40) NOT NULL,
      notify_channel varchar(10) NOT NULL DEFAULT 'none',
      customer_phone varchar(20) NULL,
      ready_at timestamptz NULL,
      ready_notified_at timestamptz NULL,
      phone_purged_at timestamptz NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qr_trackers_channel CHECK (notify_channel IN ('none','sms','whatsapp'))
    );
    CREATE UNIQUE INDEX ux_qr_trackers_token ON ${APP}.qr_order_trackers (token);
    CREATE UNIQUE INDEX ux_qr_trackers_order ON ${APP}.qr_order_trackers (order_id);

    CREATE TABLE ${APP}.qr_push_subscriptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tracker_id uuid NOT NULL REFERENCES ${APP}.qr_order_trackers(id) ON DELETE CASCADE,
      endpoint varchar(500) NOT NULL,
      p256dh varchar(200) NOT NULL,
      auth varchar(100) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      failure_count integer NOT NULL DEFAULT 0,
      last_sent_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ux_qr_push_endpoint ON ${APP}.qr_push_subscriptions (tracker_id, endpoint);

    CREATE TABLE ${APP}.qr_notifications (
      id bigserial PRIMARY KEY,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      kind varchar(30) NOT NULL,
      severity varchar(10) NOT NULL DEFAULT 'info',
      channel varchar(10) NOT NULL DEFAULT 'internal',
      delivery_status varchar(10) NULL,
      target_role varchar(10) NOT NULL DEFAULT 'waiter',
      target_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE CASCADE,
      table_id uuid NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE SET NULL,
      request_id uuid NULL,
      draft_id uuid NULL,
      order_id uuid NULL,
      title varchar(200) NOT NULL,
      payload jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      read_at timestamptz NULL,
      read_by uuid NULL,
      CONSTRAINT ck_qr_notif_severity CHECK (severity IN ('info','warning','red')),
      CONSTRAINT ck_qr_notif_role CHECK (target_role IN ('waiter','manager','all'))
    );
    CREATE INDEX ix_qr_notif_branch ON ${APP}.qr_notifications (branch_id, id DESC);
    CREATE INDEX ix_qr_notif_user ON ${APP}.qr_notifications (target_user_id, read_at);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.qr_notifications;
    DROP TABLE IF EXISTS ${APP}.qr_push_subscriptions;
    DROP TABLE IF EXISTS ${APP}.qr_order_trackers;
    DROP TABLE IF EXISTS ${APP}.qr_order_draft_items;
    DROP TABLE IF EXISTS ${APP}.qr_order_drafts;
    DROP TABLE IF EXISTS ${APP}.qr_service_requests;
    DROP TABLE IF EXISTS ${APP}.qr_table_sessions;
    DROP TABLE IF EXISTS ${APP}.qr_section_waiters;
    DROP TABLE IF EXISTS ${APP}.qr_table_tokens;
    DROP TABLE IF EXISTS ${APP}.qr_settings;
  `);
}

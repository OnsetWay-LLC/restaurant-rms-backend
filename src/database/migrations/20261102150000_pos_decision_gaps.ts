import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS decision gaps (2026-11-02):
 * - pos_customer_debts (E2): a bounced cheque becomes an open debt that the
 *   credit balance counts.
 * - pos_branch_settings (E4, E5, B4, B11): cheque approval threshold, cheque
 *   alert window, tip mode, QR price rule.
 * - ses_report_snapshots (B15): UPDATE / DELETE are blocked by a trigger, the
 *   official Z report is frozen.
 * - pos_kitchen_ticket_archive + pos_order_lines.kitchen_archived_at (B19).
 * - pos_order_notes (B18): append-only call notes.
 * - pos_split_shares (D1): equal-split slots a payment can settle.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.pos_customer_debts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      cheque_id uuid NULL UNIQUE REFERENCES ${APP}.pos_cheques(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      reason varchar(200) NOT NULL,
      status varchar(15) NOT NULL DEFAULT 'open',
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz NULL,
      CONSTRAINT ck_pos_customer_debts_amount CHECK (amount > 0),
      CONSTRAINT ck_pos_customer_debts_status CHECK (
        status IN ('open','settled','written_off')
      )
    );
    CREATE INDEX ix_pos_customer_debts_customer
      ON ${APP}.pos_customer_debts (customer_id, status);

    ALTER TABLE ${APP}.pos_branch_settings
      ADD COLUMN cheque_approval_threshold numeric(18,4) NOT NULL DEFAULT 500.000,
      ADD COLUMN cheque_alert_days integer NOT NULL DEFAULT 3,
      ADD COLUMN tip_mode varchar(20) NOT NULL DEFAULT 'individual',
      ADD COLUMN qr_same_price boolean NOT NULL DEFAULT true,
      ADD CONSTRAINT ck_pos_branch_settings_threshold CHECK (cheque_approval_threshold >= 0),
      ADD CONSTRAINT ck_pos_branch_settings_alert CHECK (cheque_alert_days BETWEEN 0 AND 60),
      ADD CONSTRAINT ck_pos_branch_settings_tip_mode CHECK (
        tip_mode IN ('individual','shared_by_hours')
      );

    CREATE FUNCTION ${APP}.ses_report_snapshots_frozen() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'ses_report_snapshots is append-only (the Z report is frozen)'
        USING ERRCODE = 'restrict_violation';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_ses_report_snapshots_frozen
      BEFORE UPDATE OR DELETE ON ${APP}.ses_report_snapshots
      FOR EACH ROW EXECUTE FUNCTION ${APP}.ses_report_snapshots_frozen();

    ALTER TABLE ${APP}.pos_order_lines
      ADD COLUMN kitchen_archived_at timestamptz NULL;

    CREATE TABLE ${APP}.pos_kitchen_ticket_archive (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      daily_no integer NOT NULL,
      order_type varchar(20) NOT NULL,
      table_code varchar(60) NULL,
      station_id uuid NULL,
      send_batch integer NULL,
      name varchar(200) NOT NULL,
      quantity numeric(18,4) NOT NULL,
      course integer NOT NULL,
      notes text NULL,
      modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
      kitchen_status varchar(20) NOT NULL,
      line_status varchar(20) NOT NULL,
      sent_at timestamptz NULL,
      ready_at timestamptz NULL,
      served_at timestamptz NULL,
      event varchar(20) NOT NULL,
      actor_user_id uuid NULL,
      archived_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_kitchen_archive_event CHECK (
        event IN ('ready','served','voided','auto_archived')
      )
    );
    CREATE INDEX ix_pos_kitchen_archive_branch
      ON ${APP}.pos_kitchen_ticket_archive (branch_id, archived_at DESC);
    CREATE INDEX ix_pos_kitchen_archive_order
      ON ${APP}.pos_kitchen_ticket_archive (order_id);

    CREATE TABLE ${APP}.pos_order_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      author_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      text text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_order_notes_text CHECK (length(btrim(text)) > 0)
    );
    CREATE INDEX ix_pos_order_notes_order ON ${APP}.pos_order_notes (order_id, created_at);

    CREATE FUNCTION ${APP}.pos_order_notes_append_only() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'pos_order_notes is append-only'
        USING ERRCODE = 'restrict_violation';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_pos_order_notes_append_only
      BEFORE UPDATE OR DELETE ON ${APP}.pos_order_notes
      FOR EACH ROW EXECUTE FUNCTION ${APP}.pos_order_notes_append_only();

    CREATE TABLE ${APP}.pos_split_shares (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      seat_no integer NOT NULL,
      amount numeric(18,4) NOT NULL,
      status varchar(15) NOT NULL DEFAULT 'open',
      payment_id uuid NULL REFERENCES ${APP}.pos_payments(id) ON DELETE RESTRICT,
      paid_at timestamptz NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_split_shares_amount CHECK (amount >= 0),
      CONSTRAINT ck_pos_split_shares_status CHECK (
        status IN ('open','paid','cancelled')
      )
    );
    CREATE UNIQUE INDEX ux_pos_split_shares_seat
      ON ${APP}.pos_split_shares (order_id, seat_no) WHERE status <> 'cancelled';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_split_shares;
    DROP TRIGGER IF EXISTS trg_pos_order_notes_append_only ON ${APP}.pos_order_notes;
    DROP TABLE IF EXISTS ${APP}.pos_order_notes;
    DROP FUNCTION IF EXISTS ${APP}.pos_order_notes_append_only();
    DROP TABLE IF EXISTS ${APP}.pos_kitchen_ticket_archive;
    ALTER TABLE ${APP}.pos_order_lines DROP COLUMN IF EXISTS kitchen_archived_at;
    DROP TRIGGER IF EXISTS trg_ses_report_snapshots_frozen ON ${APP}.ses_report_snapshots;
    DROP FUNCTION IF EXISTS ${APP}.ses_report_snapshots_frozen();
    ALTER TABLE ${APP}.pos_branch_settings
      DROP CONSTRAINT IF EXISTS ck_pos_branch_settings_tip_mode,
      DROP CONSTRAINT IF EXISTS ck_pos_branch_settings_alert,
      DROP CONSTRAINT IF EXISTS ck_pos_branch_settings_threshold,
      DROP COLUMN IF EXISTS qr_same_price,
      DROP COLUMN IF EXISTS tip_mode,
      DROP COLUMN IF EXISTS cheque_alert_days,
      DROP COLUMN IF EXISTS cheque_approval_threshold;
    DROP TABLE IF EXISTS ${APP}.pos_customer_debts;
  `);
}

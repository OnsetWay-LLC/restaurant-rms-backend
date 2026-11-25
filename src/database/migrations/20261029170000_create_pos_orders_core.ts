import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1a — floor (sections, tables) and the order core: orders, lines,
 * line modifiers and the tamper-evident cart trail.
 *
 * Decisions (team lead, 2026-10-29): A6 no sale without an open work period
 * AND an open cash session; A7 one status list; B5 a parked order keeps its
 * table; B10 30 s edit lock + heartbeat; B12 hash chain on the cart trail
 * for everyone; prices, names and tax group are frozen on the line when it
 * is added.
 *
 * - pos_orders.order_type uses the menu channel codes.
 * - One active order per table (partial unique index); merge is later.
 * - pos_order_events is append-only (trigger) and chained:
 *   hash = sha256(prev_hash | seq | type | payload | actor | at).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.tbl_sections (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      name varchar(100) NOT NULL,
      sort_order integer NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL
    );
    CREATE UNIQUE INDEX ux_tbl_sections_branch_name
      ON ${APP}.tbl_sections (branch_id, lower(name));

    CREATE TABLE ${APP}.tbl_tables (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      section_id uuid NOT NULL REFERENCES ${APP}.tbl_sections(id) ON DELETE RESTRICT,
      code varchar(20) NOT NULL,
      seats integer NOT NULL DEFAULT 4,
      status varchar(20) NOT NULL DEFAULT 'available',
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_tbl_tables_seats CHECK (seats BETWEEN 1 AND 100),
      CONSTRAINT ck_tbl_tables_status CHECK (status IN ('available','occupied','cleaning','blocked'))
    );
    CREATE UNIQUE INDEX ux_tbl_tables_branch_code
      ON ${APP}.tbl_tables (branch_id, lower(code));

    CREATE TABLE ${APP}.pos_order_counters (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      business_date date NOT NULL,
      last_no integer NOT NULL DEFAULT 0,
      PRIMARY KEY (branch_id, business_date)
    );

    CREATE TABLE ${APP}.pos_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      cash_session_id uuid NOT NULL REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      order_type varchar(20) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      daily_no integer NOT NULL,
      table_id uuid NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE RESTRICT,
      guests integer NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      opened_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      responsible_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      currency_code varchar(3) NOT NULL,
      notes text NULL,
      client_generated_id varchar(64) NULL,
      locked_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      lock_expires_at timestamptz NULL,
      version integer NOT NULL DEFAULT 1,
      cancel_reason text NULL,
      closed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_pos_orders_type CHECK (
        order_type IN ('dine_in','takeaway','delivery','drive_thru','kiosk','qr_order')
      ),
      CONSTRAINT ck_pos_orders_status CHECK (
        status IN ('draft','confirmed','in_kitchen','ready','served','paid','closed',
                   'parked','voided','refunded','cancelled','merged')
      ),
      CONSTRAINT ck_pos_orders_guests CHECK (guests IS NULL OR guests BETWEEN 1 AND 500)
    );
    CREATE UNIQUE INDEX ux_pos_orders_daily_no
      ON ${APP}.pos_orders (branch_id, business_date, daily_no);
    CREATE UNIQUE INDEX ux_pos_orders_client_id
      ON ${APP}.pos_orders (terminal_id, client_generated_id) WHERE client_generated_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_pos_orders_active_table
      ON ${APP}.pos_orders (table_id)
      WHERE table_id IS NOT NULL
        AND status IN ('draft','confirmed','in_kitchen','ready','served','parked');
    CREATE INDEX ix_pos_orders_branch_status ON ${APP}.pos_orders (branch_id, status, created_at);
    CREATE INDEX ix_pos_orders_shift ON ${APP}.pos_orders (shift_id, status);
    CREATE INDEX ix_pos_orders_responsible ON ${APP}.pos_orders (responsible_user_id, status);

    CREATE TABLE ${APP}.pos_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      line_no integer NOT NULL,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      name varchar(150) NOT NULL,
      names jsonb NULL,
      sku varchar(60) NULL,
      quantity numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      modifiers_total numeric(18,4) NOT NULL DEFAULT 0,
      price_source varchar(20) NULL,
      tax_group_code varchar(60) NULL,
      discount_amount numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL DEFAULT 'active',
      kitchen_status varchar(20) NOT NULL DEFAULT 'pending',
      course smallint NOT NULL DEFAULT 1,
      notes text NULL,
      sent_at timestamptz NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      removed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      removed_at timestamptz NULL,
      remove_reason text NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_pos_order_lines_qty CHECK (quantity > 0),
      CONSTRAINT ck_pos_order_lines_price CHECK (unit_price >= 0),
      CONSTRAINT ck_pos_order_lines_discount CHECK (discount_amount >= 0),
      CONSTRAINT ck_pos_order_lines_status CHECK (status IN ('active','removed','voided')),
      CONSTRAINT ck_pos_order_lines_kitchen CHECK (
        kitchen_status IN ('pending','sent','ready','served')
      ),
      CONSTRAINT ck_pos_order_lines_course CHECK (course BETWEEN 1 AND 9),
      CONSTRAINT ux_pos_order_lines_no UNIQUE (order_id, line_no)
    );
    CREATE INDEX ix_pos_order_lines_order ON ${APP}.pos_order_lines (order_id, status);

    CREATE TABLE ${APP}.pos_order_line_modifiers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      group_id uuid NOT NULL,
      option_id uuid NOT NULL,
      group_name varchar(150) NOT NULL,
      name varchar(150) NOT NULL,
      names jsonb NULL,
      price_delta numeric(18,4) NOT NULL DEFAULT 0
    );
    CREATE INDEX ix_pos_order_line_modifiers_line ON ${APP}.pos_order_line_modifiers (line_id);

    CREATE TABLE ${APP}.pos_order_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      seq integer NOT NULL,
      event_type varchar(40) NOT NULL,
      line_id uuid NULL,
      payload jsonb NOT NULL,
      reason text NULL,
      actor_user_id uuid NOT NULL,
      prev_hash char(64) NULL,
      hash char(64) NOT NULL,
      created_at timestamptz NOT NULL,
      CONSTRAINT ux_pos_order_events_seq UNIQUE (order_id, seq)
    );

    CREATE FUNCTION ${APP}.pos_order_events_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'pos_order_events is append-only';
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_pos_order_events_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.pos_order_events
      FOR EACH ROW EXECUTE FUNCTION ${APP}.pos_order_events_immutable();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_order_events;
    DROP FUNCTION IF EXISTS ${APP}.pos_order_events_immutable();
    DROP TABLE IF EXISTS ${APP}.pos_order_line_modifiers;
    DROP TABLE IF EXISTS ${APP}.pos_order_lines;
    DROP TABLE IF EXISTS ${APP}.pos_orders;
    DROP TABLE IF EXISTS ${APP}.pos_order_counters;
    DROP TABLE IF EXISTS ${APP}.tbl_tables;
    DROP TABLE IF EXISTS ${APP}.tbl_sections;
  `);
}

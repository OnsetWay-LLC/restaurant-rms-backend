import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1d — refunds after payment (FR-POS-009, B7: a closed invoice is never
 * cancelled, the refund is the answer). A refund is its own document linked
 * to the order and the invoice (a credit note): the invoice is never edited.
 * It has its own gap-free number per branch and year, goes out through the
 * shift and cash session that pays it, and reverses the sale in the
 * accounts. Rows are never deleted.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_orders
      ADD COLUMN refunded_total numeric(18,4) NOT NULL DEFAULT 0;

    CREATE TABLE ${APP}.pos_refund_counters (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      refund_year integer NOT NULL,
      last_no integer NOT NULL DEFAULT 0,
      PRIMARY KEY (branch_id, refund_year)
    );

    CREATE TABLE ${APP}.pos_refunds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      refund_no varchar(40) NOT NULL,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      invoice_id uuid NOT NULL REFERENCES ${APP}.pos_invoices(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      cash_session_id uuid NOT NULL REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      method varchar(20) NOT NULL,
      amount numeric(18,4) NOT NULL,
      net_amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL,
      service_charge_amount numeric(18,4) NOT NULL DEFAULT 0,
      currency_code varchar(3) NOT NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      reason_code varchar(30) NOT NULL,
      reason text NULL,
      reference varchar(100) NULL,
      status varchar(12) NOT NULL DEFAULT 'completed',
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      journal_entry_id uuid NULL,
      client_generated_id varchar(64) NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_refunds_method CHECK (method IN ('cash','card','wallet','bank_transfer','on_account')),
      CONSTRAINT ck_pos_refunds_status CHECK (status IN ('completed','pending','failed')),
      CONSTRAINT ck_pos_refunds_amount CHECK (amount > 0)
    );
    CREATE UNIQUE INDEX ux_pos_refunds_no ON ${APP}.pos_refunds (refund_no);
    CREATE INDEX ix_pos_refunds_order ON ${APP}.pos_refunds (order_id);
    CREATE INDEX ix_pos_refunds_session ON ${APP}.pos_refunds (cash_session_id, method, status);
    CREATE UNIQUE INDEX ux_pos_refunds_client_id
      ON ${APP}.pos_refunds (terminal_id, client_generated_id) WHERE client_generated_id IS NOT NULL;

    CREATE TABLE ${APP}.pos_refund_lines (
      refund_id uuid NOT NULL REFERENCES ${APP}.pos_refunds(id) ON DELETE RESTRICT,
      order_line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      quantity numeric(18,4) NOT NULL,
      net_amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL,
      service_charge_amount numeric(18,4) NOT NULL DEFAULT 0,
      PRIMARY KEY (refund_id, order_line_id)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_refund_lines;
    DROP TABLE IF EXISTS ${APP}.pos_refunds;
    DROP TABLE IF EXISTS ${APP}.pos_refund_counters;
    ALTER TABLE ${APP}.pos_orders DROP COLUMN IF EXISTS refunded_total;
  `);
}

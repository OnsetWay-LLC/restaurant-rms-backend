import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1c — payments, invoices and the sale journal entry type.
 *
 * Decisions (team lead, 2026-10-29): A3 one gap-free invoice counter per
 * branch and per year (every branch is its own tax entity); A4 the cash
 * ledger is the cash session, so a cash payment belongs to the session that
 * collected it (A5); A8 payment methods; B4 tips are individual; B6 amounts
 * have 3 decimals and a payment matches the bill within 0.010.
 *
 * - pos_payments: one row per tender. Cash keeps what was handed over and
 *   the change. Never deleted.
 * - pos_invoice_counters + pos_invoices: the invoice is issued when the bill
 *   is fully paid; its number comes from the branch/year counter inside the
 *   same transaction, so a rolled-back sale leaves no gap. The row is
 *   immutable apart from the journal link and its status.
 * - pos_item_revenue_class: food or beverage sales account of an item
 *   (default food) until the menu carries it.
 * - 'sale' joins the journal entry types.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_orders
      ADD COLUMN payable_total numeric(18,4) NULL,
      ADD COLUMN paid_at timestamptz NULL,
      ADD COLUMN invoice_id uuid NULL;

    CREATE TABLE ${APP}.pos_invoice_counters (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      invoice_year integer NOT NULL,
      last_no integer NOT NULL DEFAULT 0,
      PRIMARY KEY (branch_id, invoice_year)
    );

    CREATE TABLE ${APP}.pos_invoices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      invoice_year integer NOT NULL,
      invoice_seq integer NOT NULL,
      invoice_no varchar(40) NOT NULL,
      business_date date NOT NULL,
      issued_at timestamptz NOT NULL DEFAULT now(),
      issued_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      currency_code varchar(3) NOT NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      subtotal numeric(18,4) NOT NULL,
      discount_total numeric(18,4) NOT NULL DEFAULT 0,
      service_charge numeric(18,4) NOT NULL DEFAULT 0,
      sales_tax numeric(18,4) NOT NULL DEFAULT 0,
      tip_total numeric(18,4) NOT NULL DEFAULT 0,
      rounding_adjustment numeric(18,4) NOT NULL DEFAULT 0,
      grand_total numeric(18,4) NOT NULL,
      tax_calculation_log_id uuid NULL,
      snapshot jsonb NOT NULL,
      journal_entry_id uuid NULL,
      status varchar(12) NOT NULL DEFAULT 'issued',
      CONSTRAINT ck_pos_invoices_status CHECK (status IN ('issued','refunded')),
      CONSTRAINT ux_pos_invoices_order UNIQUE (order_id),
      CONSTRAINT ux_pos_invoices_seq UNIQUE (branch_id, invoice_year, invoice_seq),
      CONSTRAINT ux_pos_invoices_no UNIQUE (invoice_no)
    );
    ALTER TABLE ${APP}.pos_orders
      ADD CONSTRAINT fk_pos_orders_invoice FOREIGN KEY (invoice_id)
      REFERENCES ${APP}.pos_invoices(id) ON DELETE RESTRICT;

    CREATE FUNCTION ${APP}.pos_invoices_guard() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'pos_invoices rows cannot be deleted';
      END IF;
      IF NEW.invoice_no <> OLD.invoice_no OR NEW.invoice_seq <> OLD.invoice_seq
         OR NEW.invoice_year <> OLD.invoice_year OR NEW.branch_id <> OLD.branch_id
         OR NEW.order_id <> OLD.order_id OR NEW.grand_total <> OLD.grand_total
         OR NEW.subtotal <> OLD.subtotal OR NEW.sales_tax <> OLD.sales_tax
         OR NEW.snapshot <> OLD.snapshot OR NEW.issued_at <> OLD.issued_at THEN
        RAISE EXCEPTION 'an issued pos invoice is immutable';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_pos_invoices_guard
      BEFORE UPDATE OR DELETE ON ${APP}.pos_invoices
      FOR EACH ROW EXECUTE FUNCTION ${APP}.pos_invoices_guard();

    CREATE TABLE ${APP}.pos_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      cash_session_id uuid NOT NULL REFERENCES ${APP}.ses_cash_sessions(id) ON DELETE RESTRICT,
      method varchar(20) NOT NULL,
      amount numeric(18,4) NOT NULL,
      tendered numeric(18,4) NULL,
      change_given numeric(18,4) NOT NULL DEFAULT 0,
      tip_amount numeric(18,4) NOT NULL DEFAULT 0,
      tip_user_id uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      currency_code varchar(3) NOT NULL,
      reference varchar(100) NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      status varchar(12) NOT NULL DEFAULT 'completed',
      client_generated_id varchar(64) NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_payments_method CHECK (
        method IN ('cash','card','wallet','voucher','credit','on_account','bank_transfer','cheque')
      ),
      CONSTRAINT ck_pos_payments_status CHECK (status IN ('completed','voided')),
      CONSTRAINT ck_pos_payments_amount CHECK (amount > 0),
      CONSTRAINT ck_pos_payments_tip CHECK (tip_amount >= 0)
    );
    CREATE INDEX ix_pos_payments_order ON ${APP}.pos_payments (order_id);
    CREATE INDEX ix_pos_payments_session ON ${APP}.pos_payments (cash_session_id, method, status);
    CREATE UNIQUE INDEX ux_pos_payments_client_id
      ON ${APP}.pos_payments (terminal_id, client_generated_id) WHERE client_generated_id IS NOT NULL;

    CREATE TABLE ${APP}.pos_item_revenue_class (
      item_id uuid PRIMARY KEY REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      revenue_class varchar(10) NOT NULL,
      CONSTRAINT ck_pos_item_revenue_class CHECK (revenue_class IN ('food','beverage'))
    );

    ALTER TABLE ${APP}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment', 'purchase', 'opening', 'closing', 'sale'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment', 'purchase', 'opening', 'closing'));
    DROP TABLE IF EXISTS ${APP}.pos_item_revenue_class;
    DROP TABLE IF EXISTS ${APP}.pos_payments;
    ALTER TABLE ${APP}.pos_orders DROP CONSTRAINT IF EXISTS fk_pos_orders_invoice;
    DROP TRIGGER IF EXISTS trg_pos_invoices_guard ON ${APP}.pos_invoices;
    DROP FUNCTION IF EXISTS ${APP}.pos_invoices_guard();
    DROP TABLE IF EXISTS ${APP}.pos_invoices;
    DROP TABLE IF EXISTS ${APP}.pos_invoice_counters;
    ALTER TABLE ${APP}.pos_orders
      DROP COLUMN IF EXISTS invoice_id,
      DROP COLUMN IF EXISTS paid_at,
      DROP COLUMN IF EXISTS payable_total;
  `);
}

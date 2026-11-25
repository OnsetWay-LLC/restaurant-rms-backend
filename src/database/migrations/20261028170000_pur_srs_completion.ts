import type { Knex } from 'knex';

const S = 'app';

/*
 * PUR — completion of the purchasing SRS (FR-PUR-001..016).
 * Additive only: new tables, new nullable / defaulted columns, widened
 * CHECK constraints. Existing rows keep their meaning.
 *
 *  002 supplier items + agreed prices, contacts
 *  003 supplier scoring (computed — no table)
 *  004 RFQ e-mail send / response link
 *  005 per-line award
 *  008 over-receipt exceptional approval
 *  009 quality control on receipts
 *  010 invoice on several orders + declared total
 *  011 fixed-amount tolerance
 *  012 debit notes + unlinked returns
 *  013 landed cost
 *  014 idempotent payments
 *  015 supplier statement matching
 *  016 partial conversion of requests
 *  BR-PUR-02 order revisions (-R1)
 */
export async function up(knex: Knex): Promise<void> {
  /* ------------------------------ settings -------------------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_settings
      ADD COLUMN IF NOT EXISTS tolerance_amount numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS over_receipt_requires_approval boolean NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS unlinked_return_requires_approval boolean NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS award_justification_threshold numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS rfq_link_valid_days integer NOT NULL DEFAULT 14,
      ADD COLUMN IF NOT EXISTS qc_required boolean NOT NULL DEFAULT false;
    ALTER TABLE ${S}.pur_settings
      ADD CONSTRAINT chk_pur_settings_amounts CHECK (
        tolerance_amount >= 0 AND award_justification_threshold >= 0
        AND rfq_link_valid_days > 0
      );
  `);

  /* ------------------------------ event types ----------------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_document_events
      DROP CONSTRAINT IF EXISTS chk_pur_events_type;
    ALTER TABLE ${S}.pur_document_events
      ADD CONSTRAINT chk_pur_events_type CHECK (
        document_type IN ('request', 'rfq', 'order', 'receipt', 'invoice',
                          'return', 'debit_note', 'landed_cost')
      );
  `);

  /* ------------------------------ 002 supplier items / contacts ----- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_supplier_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      supplier_item_code varchar(100) NULL,
      agreed_price numeric(18,4) NULL,
      currency_code varchar(3) NULL,
      tax_group_code varchar(40) NULL,
      min_order_qty numeric(18,4) NOT NULL DEFAULT 0,
      lead_time_days integer NULL,
      is_preferred boolean NOT NULL DEFAULT false,
      valid_from date NULL,
      valid_to date NULL,
      is_active boolean NOT NULL DEFAULT true,
      notes varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_supplier_items_price CHECK (agreed_price IS NULL OR agreed_price >= 0),
      CONSTRAINT chk_pur_supplier_items_moq CHECK (min_order_qty >= 0),
      CONSTRAINT chk_pur_supplier_items_dates CHECK (
        valid_from IS NULL OR valid_to IS NULL OR valid_to >= valid_from
      )
    );
    CREATE UNIQUE INDEX uq_pur_supplier_items_active
      ON ${S}.pur_supplier_items (supplier_id, item_id, uom_id) WHERE is_active;
    CREATE INDEX idx_pur_supplier_items_item
      ON ${S}.pur_supplier_items (item_id) WHERE is_active;

    CREATE TABLE ${S}.pur_supplier_contacts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE CASCADE,
      name varchar(150) NOT NULL,
      job_title varchar(100) NULL,
      phone varchar(40) NULL,
      email varchar(200) NULL,
      is_primary boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL
    );
    CREATE INDEX idx_pur_supplier_contacts_supplier
      ON ${S}.pur_supplier_contacts (supplier_id);
  `);

  /* ------------------------------ 016 partial conversion ------------ */
  await knex.raw(`
    ALTER TABLE ${S}.pur_purchase_request_lines
      ADD COLUMN IF NOT EXISTS qty_converted numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.pur_purchase_request_lines
      ADD CONSTRAINT chk_pur_request_lines_converted CHECK (qty_converted >= 0);
    ALTER TABLE ${S}.pur_purchase_requests
      DROP CONSTRAINT IF EXISTS chk_pur_requests_status;
    ALTER TABLE ${S}.pur_purchase_requests
      ADD CONSTRAINT chk_pur_requests_status CHECK (
        status IN ('draft', 'pending_approval', 'approved',
                   'partially_converted', 'converted', 'cancelled')
      );
    CREATE TABLE ${S}.pur_request_conversions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      request_line_id uuid NOT NULL
        REFERENCES ${S}.pur_purchase_request_lines (id) ON DELETE CASCADE,
      order_id uuid NOT NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE CASCADE,
      qty numeric(18,4) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_pur_request_conv_qty CHECK (qty > 0)
    );
    CREATE INDEX idx_pur_request_conv_line
      ON ${S}.pur_request_conversions (request_line_id);
  `);

  /* ------------------------------ BR-PUR-02 order revisions --------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_purchase_orders
      ADD COLUMN IF NOT EXISTS revision_no integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS revision_of_id uuid NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS superseded_by_id uuid NULL,
      ADD COLUMN IF NOT EXISTS revision_reason varchar(500) NULL;
    ALTER TABLE ${S}.pur_purchase_orders
      DROP CONSTRAINT IF EXISTS chk_pur_orders_status;
    ALTER TABLE ${S}.pur_purchase_orders
      ADD CONSTRAINT chk_pur_orders_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'sent',
                   'partially_received', 'received', 'invoiced', 'closed',
                   'cancelled', 'superseded')
      );
  `);

  /* ------------------------------ 004 / 005 RFQ --------------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_rfq_suppliers
      ADD COLUMN IF NOT EXISTS token_hash varchar(64) NULL,
      ADD COLUMN IF NOT EXISTS token_expires_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS email_to varchar(200) NULL,
      ADD COLUMN IF NOT EXISTS sent_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS viewed_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS responded_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS email_status varchar(20) NOT NULL DEFAULT 'not_sent';
    ALTER TABLE ${S}.pur_rfq_suppliers
      ADD CONSTRAINT chk_pur_rfq_suppliers_email CHECK (
        email_status IN ('not_sent', 'sent', 'failed', 'viewed', 'responded')
      );
    CREATE UNIQUE INDEX uq_pur_rfq_suppliers_token
      ON ${S}.pur_rfq_suppliers (token_hash) WHERE token_hash IS NOT NULL;

    ALTER TABLE ${S}.pur_rfq_quote_lines
      ADD COLUMN IF NOT EXISTS award_status varchar(20) NOT NULL DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS award_note varchar(500) NULL,
      ADD COLUMN IF NOT EXISTS awarded_order_id uuid NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE SET NULL;
    ALTER TABLE ${S}.pur_rfq_quote_lines
      ADD CONSTRAINT chk_pur_rfq_quote_lines_award CHECK (
        award_status IN ('pending', 'awarded', 'not_awarded')
      );
    ALTER TABLE ${S}.pur_rfqs
      ADD COLUMN IF NOT EXISTS award_justification varchar(1000) NULL;
    ALTER TABLE ${S}.pur_rfqs
      DROP CONSTRAINT IF EXISTS chk_pur_rfqs_status;
    ALTER TABLE ${S}.pur_rfqs
      ADD CONSTRAINT chk_pur_rfqs_status CHECK (
        status IN ('draft', 'sent', 'quoted', 'partially_awarded', 'awarded', 'cancelled')
      );
  `);

  /* ------------------------------ 008 / 009 receipts ---------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_reject_reasons (
      code varchar(40) PRIMARY KEY,
      name_en varchar(120) NOT NULL,
      name_ar varchar(120) NOT NULL,
      is_active boolean NOT NULL DEFAULT true
    );
    INSERT INTO ${S}.pur_reject_reasons (code, name_en, name_ar) VALUES
      ('damaged', 'Damaged', 'تالف'),
      ('expired', 'Expired / short shelf life', 'منتهي الصلاحية / صلاحية قصيرة'),
      ('wrong_item', 'Wrong item', 'صنف خاطئ'),
      ('quality', 'Failed quality spec', 'لا يطابق مواصفات الجودة'),
      ('temperature', 'Temperature breach', 'مخالفة درجة الحرارة'),
      ('packaging', 'Packaging defect', 'عيب في التغليف'),
      ('other', 'Other', 'أخرى');

    ALTER TABLE ${S}.pur_goods_receipt_lines
      ADD COLUMN IF NOT EXISTS reject_reason_code varchar(40) NULL
        REFERENCES ${S}.pur_reject_reasons (code) ON DELETE RESTRICT;

    ALTER TABLE ${S}.pur_goods_receipts
      ADD COLUMN IF NOT EXISTS qc_status varchar(20) NOT NULL DEFAULT 'not_required',
      ADD COLUMN IF NOT EXISTS inspected_by uuid NULL,
      ADD COLUMN IF NOT EXISTS inspected_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS qc_notes varchar(500) NULL,
      ADD COLUMN IF NOT EXISTS over_receipt_approved_by uuid NULL,
      ADD COLUMN IF NOT EXISTS over_receipt_approved_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS over_receipt_reason varchar(500) NULL;
    ALTER TABLE ${S}.pur_goods_receipts
      ADD CONSTRAINT chk_pur_receipts_qc CHECK (
        qc_status IN ('not_required', 'pending', 'passed', 'partial', 'rejected')
      );
  `);

  /* ------------------------------ 010 / 011 invoices ---------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_invoices
      ADD COLUMN IF NOT EXISTS declared_total numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS declared_total_diff numeric(18,4) NULL;
    CREATE TABLE ${S}.pur_invoice_orders (
      invoice_id uuid NOT NULL REFERENCES ${S}.pur_invoices (id) ON DELETE CASCADE,
      order_id uuid NOT NULL REFERENCES ${S}.pur_purchase_orders (id) ON DELETE RESTRICT,
      PRIMARY KEY (invoice_id, order_id)
    );
    CREATE INDEX idx_pur_invoice_orders_order
      ON ${S}.pur_invoice_orders (order_id);
    INSERT INTO ${S}.pur_invoice_orders (invoice_id, order_id)
      SELECT id, order_id FROM ${S}.pur_invoices WHERE order_id IS NOT NULL
      ON CONFLICT DO NOTHING;
  `);

  /* ------------------------------ 014 idempotent payments ----------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_idempotency_keys (
      key_hash varchar(64) PRIMARY KEY,
      scope varchar(100) NOT NULL,
      request_hash varchar(64) NOT NULL,
      response jsonb NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  /* ------------------------------ 012 returns / debit notes --------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_returns
      ADD COLUMN IF NOT EXISTS return_type varchar(10) NOT NULL DEFAULT 'linked',
      ADD COLUMN IF NOT EXISTS reason_code varchar(40) NULL,
      ADD COLUMN IF NOT EXISTS approved_by uuid NULL,
      ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS approval_note varchar(500) NULL;
    ALTER TABLE ${S}.pur_returns
      ADD CONSTRAINT chk_pur_returns_type CHECK (return_type IN ('linked', 'unlinked'));
    ALTER TABLE ${S}.pur_returns
      DROP CONSTRAINT IF EXISTS chk_pur_returns_status;
    ALTER TABLE ${S}.pur_returns
      ADD CONSTRAINT chk_pur_returns_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'posted', 'cancelled')
      );
    ALTER TABLE ${S}.pur_return_lines
      ALTER COLUMN receipt_line_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS batch_no varchar(100) NULL;

    CREATE TABLE ${S}.pur_debit_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      debit_note_number varchar(40) NOT NULL UNIQUE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      return_id uuid NULL REFERENCES ${S}.pur_returns (id) ON DELETE RESTRICT,
      invoice_id uuid NULL REFERENCES ${S}.pur_invoices (id) ON DELETE RESTRICT,
      kind varchar(12) NOT NULL DEFAULT 'manual',
      status varchar(12) NOT NULL DEFAULT 'draft',
      note_date date NOT NULL,
      reason varchar(500) NOT NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      total numeric(18,4) NOT NULL DEFAULT 0,
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      counter_account_id uuid NULL REFERENCES ${S}.acc_accounts (id) ON DELETE RESTRICT,
      journal_entry_id uuid NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_debit_notes_kind CHECK (kind IN ('return', 'manual')),
      CONSTRAINT chk_pur_debit_notes_status CHECK (status IN ('draft', 'posted', 'cancelled')),
      CONSTRAINT chk_pur_debit_notes_amounts CHECK (subtotal >= 0 AND tax_total >= 0 AND total >= 0)
    );
    CREATE UNIQUE INDEX uq_pur_debit_notes_return
      ON ${S}.pur_debit_notes (return_id) WHERE return_id IS NOT NULL AND status <> 'cancelled';
    CREATE INDEX idx_pur_debit_notes_list
      ON ${S}.pur_debit_notes (status, supplier_id, note_date);

    ALTER TABLE ${S}.pur_invoice_credits
      ALTER COLUMN return_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS debit_note_id uuid NULL
        REFERENCES ${S}.pur_debit_notes (id) ON DELETE RESTRICT;
    ALTER TABLE ${S}.pur_invoice_credits
      ADD CONSTRAINT chk_pur_invoice_credits_source CHECK (
        return_id IS NOT NULL OR debit_note_id IS NOT NULL
      );
  `);

  /* ------------------------------ 013 landed cost ------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_landed_costs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      landed_cost_number varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      supplier_id uuid NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      invoice_id uuid NULL REFERENCES ${S}.pur_invoices (id) ON DELETE RESTRICT,
      counter_account_id uuid NOT NULL REFERENCES ${S}.acc_accounts (id) ON DELETE RESTRICT,
      cost_type varchar(20) NOT NULL DEFAULT 'freight',
      description varchar(300) NOT NULL,
      cost_date date NOT NULL,
      reference varchar(100) NULL,
      allocation_method varchar(10) NOT NULL DEFAULT 'value',
      amount numeric(18,4) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'draft',
      journal_entry_id uuid NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      reversed_at timestamptz NULL,
      reversed_by uuid NULL,
      reverse_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_landed_type CHECK (
        cost_type IN ('freight', 'customs', 'insurance', 'handling', 'other')
      ),
      CONSTRAINT chk_pur_landed_method CHECK (allocation_method IN ('value', 'qty')),
      CONSTRAINT chk_pur_landed_status CHECK (status IN ('draft', 'posted', 'reversed')),
      CONSTRAINT chk_pur_landed_amount CHECK (amount > 0)
    );
    CREATE TABLE ${S}.pur_landed_cost_receipts (
      landed_cost_id uuid NOT NULL REFERENCES ${S}.pur_landed_costs (id) ON DELETE CASCADE,
      receipt_id uuid NOT NULL REFERENCES ${S}.pur_goods_receipts (id) ON DELETE RESTRICT,
      PRIMARY KEY (landed_cost_id, receipt_id)
    );
    CREATE TABLE ${S}.pur_landed_cost_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      landed_cost_id uuid NOT NULL REFERENCES ${S}.pur_landed_costs (id) ON DELETE CASCADE,
      receipt_line_id uuid NOT NULL
        REFERENCES ${S}.pur_goods_receipt_lines (id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      allocated_amount numeric(18,4) NOT NULL,
      to_inventory numeric(18,4) NOT NULL DEFAULT 0,
      to_expense numeric(18,4) NOT NULL DEFAULT 0,
      CONSTRAINT chk_pur_landed_alloc CHECK (allocated_amount >= 0)
    );
    CREATE INDEX idx_pur_landed_alloc_line
      ON ${S}.pur_landed_cost_allocations (receipt_line_id);
    ALTER TABLE ${S}.pur_goods_receipt_lines
      ADD COLUMN IF NOT EXISTS landed_cost_total numeric(18,4) NOT NULL DEFAULT 0;
  `);

  /* ------------------------------ 015 statement matching ------------ */
  await knex.raw(`
    CREATE TABLE ${S}.pur_supplier_statements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      statement_date date NOT NULL,
      period_from date NULL,
      period_to date NULL,
      closing_balance numeric(18,4) NOT NULL,
      book_balance numeric(18,4) NULL,
      status varchar(12) NOT NULL DEFAULT 'imported',
      notes varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT chk_pur_statements_status CHECK (status IN ('imported', 'matched', 'closed'))
    );
    CREATE TABLE ${S}.pur_supplier_statement_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      statement_id uuid NOT NULL
        REFERENCES ${S}.pur_supplier_statements (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      line_date date NULL,
      reference varchar(100) NULL,
      description varchar(300) NULL,
      kind varchar(10) NOT NULL,
      amount numeric(18,4) NOT NULL,
      match_status varchar(14) NOT NULL DEFAULT 'unmatched',
      matched_invoice_id uuid NULL REFERENCES ${S}.pur_invoices (id) ON DELETE SET NULL,
      matched_payment_id uuid NULL REFERENCES ${S}.pur_invoice_payments (id) ON DELETE SET NULL,
      matched_return_id uuid NULL REFERENCES ${S}.pur_returns (id) ON DELETE SET NULL,
      matched_debit_note_id uuid NULL REFERENCES ${S}.pur_debit_notes (id) ON DELETE SET NULL,
      diff_reason varchar(300) NULL,
      matched_by uuid NULL,
      matched_at timestamptz NULL,
      note varchar(300) NULL,
      CONSTRAINT uq_pur_statement_lines_no UNIQUE (statement_id, line_no),
      CONSTRAINT chk_pur_statement_lines_kind CHECK (kind IN ('invoice', 'payment', 'credit')),
      CONSTRAINT chk_pur_statement_lines_match CHECK (
        match_status IN ('matched', 'pending_review', 'unmatched')
      )
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.pur_supplier_statement_lines;
    DROP TABLE IF EXISTS ${S}.pur_supplier_statements;
    DROP TABLE IF EXISTS ${S}.pur_landed_cost_allocations;
    DROP TABLE IF EXISTS ${S}.pur_landed_cost_receipts;
    DROP TABLE IF EXISTS ${S}.pur_landed_costs;
    DROP TABLE IF EXISTS ${S}.pur_debit_notes;
    DROP TABLE IF EXISTS ${S}.pur_idempotency_keys;
    DROP TABLE IF EXISTS ${S}.pur_invoice_orders;
    DROP TABLE IF EXISTS ${S}.pur_request_conversions;
    DROP TABLE IF EXISTS ${S}.pur_supplier_contacts;
    DROP TABLE IF EXISTS ${S}.pur_supplier_items;
  `);
  /* columns added to existing tables are left in place (additive and
     harmless); the widened CHECKs are kept so rows written with the new
     statuses stay valid after a rollback of the code. */
}

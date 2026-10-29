import type { Knex } from 'knex';

const S = 'app';

/*
 * PUR — the full purchasing module (2026-10-27): requests, RFQs, purchase
 * orders, goods receipts, supplier invoices (3-way match), payments
 * allocation, supplier returns, settings and a common event log.
 *
 * Money rules:
 *  - unit prices are WITHOUT tax; tax is added per line from the tax group;
 *  - goods receipt = stock in at the order price (Dr stock / Cr supplier);
 *  - invoice = input VAT (+ price variance) against the supplier account;
 *  - payment = a payment voucher (ACC cash vouchers) allocated to invoices.
 * Numbers are gapless via inv_document_sequences (doc_type, branch_key).
 */
export async function up(knex: Knex): Promise<void> {
  /* purchase journal entries */
  await knex.raw(`
    ALTER TABLE ${S}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${S}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment', 'purchase'));
  `);

  /* approvals: the three purchasing documents that can need a signature */
  await knex.raw(`
    ALTER TABLE ${S}.apr_policies DROP CONSTRAINT chk_apr_policies_type;
    ALTER TABLE ${S}.apr_policies ADD CONSTRAINT chk_apr_policies_type CHECK (
      document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count',
                        'pur_request', 'pur_order', 'pur_invoice')
    );
    ALTER TABLE ${S}.apr_decisions DROP CONSTRAINT chk_apr_decisions_type;
    ALTER TABLE ${S}.apr_decisions ADD CONSTRAINT chk_apr_decisions_type CHECK (
      document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count',
                        'pur_request', 'pur_order', 'pur_invoice')
    );
  `);

  /* ------------------------------ settings -------------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      price_tolerance_pct numeric(6,2) NOT NULL DEFAULT 2,
      qty_tolerance_pct numeric(6,2) NOT NULL DEFAULT 0,
      over_receipt_pct numeric(6,2) NOT NULL DEFAULT 0,
      block_unmatched_invoice boolean NOT NULL DEFAULT true,
      require_po boolean NOT NULL DEFAULT false,
      default_payment_terms_days integer NOT NULL DEFAULT 0,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_settings_single CHECK (id = 1),
      CONSTRAINT chk_pur_settings_pcts CHECK (
        price_tolerance_pct >= 0 AND qty_tolerance_pct >= 0 AND over_receipt_pct >= 0
      ),
      CONSTRAINT chk_pur_settings_terms CHECK (default_payment_terms_days >= 0)
    );
    INSERT INTO ${S}.pur_settings (id) VALUES (1);
  `);

  /* ------------------------------ event log ------------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_document_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_type varchar(20) NOT NULL,
      document_id uuid NOT NULL,
      event varchar(40) NOT NULL,
      from_status varchar(30) NULL,
      to_status varchar(30) NULL,
      note varchar(500) NULL,
      actor_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_pur_events_type CHECK (
        document_type IN ('request', 'rfq', 'order', 'receipt', 'invoice', 'return')
      )
    );
    CREATE INDEX idx_pur_events_doc
      ON ${S}.pur_document_events (document_type, document_id, created_at);
  `);

  /* ------------------------------ purchase requests ----------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_purchase_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      request_number varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      source varchar(20) NOT NULL DEFAULT 'manual',
      reorder_alert_id uuid NULL,
      needed_by date NULL,
      notes varchar(500) NULL,
      converted_order_id uuid NULL,
      submitted_at timestamptz NULL,
      submitted_by uuid NULL,
      approved_at timestamptz NULL,
      rejected_reason varchar(500) NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_requests_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'converted', 'cancelled')
      ),
      CONSTRAINT chk_pur_requests_source CHECK (source IN ('manual', 'reorder_alert'))
    );
    CREATE INDEX idx_pur_requests_list
      ON ${S}.pur_purchase_requests (status, branch_id, created_at);

    CREATE TABLE ${S}.pur_purchase_request_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      request_id uuid NOT NULL
        REFERENCES ${S}.pur_purchase_requests (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      notes varchar(500) NULL,
      CONSTRAINT uq_pur_request_lines_no UNIQUE (request_id, line_no),
      CONSTRAINT chk_pur_request_lines_qty CHECK (qty > 0)
    );
  `);

  /* ------------------------------ purchase orders ------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_purchase_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      po_number varchar(40) NOT NULL UNIQUE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      order_date date NOT NULL,
      expected_date date NULL,
      payment_terms_days integer NOT NULL DEFAULT 0,
      currency_code varchar(3) NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      total numeric(18,4) NOT NULL DEFAULT 0,
      source_request_id uuid NULL
        REFERENCES ${S}.pur_purchase_requests (id) ON DELETE RESTRICT,
      source_rfq_id uuid NULL,
      supplier_reference varchar(100) NULL,
      notes varchar(500) NULL,
      submitted_at timestamptz NULL,
      submitted_by uuid NULL,
      approved_at timestamptz NULL,
      rejected_reason varchar(500) NULL,
      sent_at timestamptz NULL,
      sent_by uuid NULL,
      closed_at timestamptz NULL,
      closed_by uuid NULL,
      close_reason varchar(500) NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_orders_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'sent',
                   'partially_received', 'received', 'invoiced', 'closed', 'cancelled')
      ),
      CONSTRAINT chk_pur_orders_terms CHECK (payment_terms_days >= 0)
    );
    CREATE INDEX idx_pur_orders_list
      ON ${S}.pur_purchase_orders (status, supplier_id, order_date);

    CREATE TABLE ${S}.pur_purchase_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      qty_ordered numeric(18,4) NOT NULL,
      qty_received numeric(18,4) NOT NULL DEFAULT 0,
      qty_invoiced numeric(18,4) NOT NULL DEFAULT 0,
      unit_price numeric(18,4) NOT NULL,
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      net_amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_total numeric(18,4) NOT NULL,
      notes varchar(500) NULL,
      CONSTRAINT uq_pur_order_lines_no UNIQUE (order_id, line_no),
      CONSTRAINT chk_pur_order_lines_qty CHECK (
        qty_ordered > 0 AND qty_received >= 0 AND qty_invoiced >= 0
      ),
      CONSTRAINT chk_pur_order_lines_price CHECK (unit_price >= 0)
    );
  `);

  await knex.raw(`
    ALTER TABLE ${S}.pur_purchase_requests
      ADD CONSTRAINT fk_pur_requests_order FOREIGN KEY (converted_order_id)
      REFERENCES ${S}.pur_purchase_orders (id) ON DELETE SET NULL
  `);

  /* ------------------------------ RFQ ------------------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_rfqs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rfq_number varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      deadline date NULL,
      source_request_id uuid NULL
        REFERENCES ${S}.pur_purchase_requests (id) ON DELETE RESTRICT,
      notes varchar(500) NULL,
      awarded_quote_id uuid NULL,
      awarded_order_id uuid NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE SET NULL,
      sent_at timestamptz NULL,
      awarded_at timestamptz NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_rfqs_status CHECK (
        status IN ('draft', 'sent', 'quoted', 'awarded', 'cancelled')
      )
    );

    CREATE TABLE ${S}.pur_rfq_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rfq_id uuid NOT NULL REFERENCES ${S}.pur_rfqs (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      notes varchar(500) NULL,
      CONSTRAINT uq_pur_rfq_lines_no UNIQUE (rfq_id, line_no),
      CONSTRAINT chk_pur_rfq_lines_qty CHECK (qty > 0)
    );

    CREATE TABLE ${S}.pur_rfq_suppliers (
      rfq_id uuid NOT NULL REFERENCES ${S}.pur_rfqs (id) ON DELETE CASCADE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      PRIMARY KEY (rfq_id, supplier_id)
    );

    CREATE TABLE ${S}.pur_rfq_quotes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rfq_id uuid NOT NULL REFERENCES ${S}.pur_rfqs (id) ON DELETE CASCADE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      valid_until date NULL,
      payment_terms_days integer NULL,
      notes varchar(500) NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      received_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT uq_pur_rfq_quotes_supplier UNIQUE (rfq_id, supplier_id)
    );

    CREATE TABLE ${S}.pur_rfq_quote_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      quote_id uuid NOT NULL REFERENCES ${S}.pur_rfq_quotes (id) ON DELETE CASCADE,
      rfq_line_id uuid NOT NULL REFERENCES ${S}.pur_rfq_lines (id) ON DELETE CASCADE,
      unit_price numeric(18,4) NOT NULL,
      tax_group_code varchar(40) NULL,
      lead_time_days integer NULL,
      CONSTRAINT uq_pur_rfq_quote_lines UNIQUE (quote_id, rfq_line_id),
      CONSTRAINT chk_pur_rfq_quote_lines_price CHECK (unit_price >= 0)
    );

    ALTER TABLE ${S}.pur_purchase_orders
      ADD CONSTRAINT fk_pur_orders_rfq FOREIGN KEY (source_rfq_id)
      REFERENCES ${S}.pur_rfqs (id) ON DELETE SET NULL;
  `);

  /* ------------------------------ goods receipts -------------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_goods_receipts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      grn_number varchar(40) NOT NULL UNIQUE,
      order_id uuid NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE RESTRICT,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      receipt_date date NOT NULL,
      delivery_note_no varchar(100) NULL,
      notes varchar(500) NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      reversed_at timestamptz NULL,
      reversed_by uuid NULL,
      reverse_reason varchar(500) NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_receipts_status CHECK (
        status IN ('draft', 'posted', 'reversed', 'cancelled')
      )
    );
    CREATE INDEX idx_pur_receipts_list
      ON ${S}.pur_goods_receipts (status, supplier_id, receipt_date);

    CREATE TABLE ${S}.pur_goods_receipt_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      receipt_id uuid NOT NULL
        REFERENCES ${S}.pur_goods_receipts (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      order_line_id uuid NULL
        REFERENCES ${S}.pur_purchase_order_lines (id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      qty_received numeric(18,4) NOT NULL,
      qty_rejected numeric(18,4) NOT NULL DEFAULT 0,
      unit_cost numeric(18,4) NOT NULL,
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      batch_no varchar(100) NULL,
      expiry_date date NULL,
      location_id uuid NULL REFERENCES ${S}.whs_locations (id) ON DELETE RESTRICT,
      reject_reason varchar(500) NULL,
      qty_returned numeric(18,4) NOT NULL DEFAULT 0,
      qty_invoiced numeric(18,4) NOT NULL DEFAULT 0,
      movement_group_id uuid NULL,
      total_cost numeric(18,4) NULL,
      CONSTRAINT uq_pur_receipt_lines_no UNIQUE (receipt_id, line_no),
      CONSTRAINT chk_pur_receipt_lines_qty CHECK (
        qty_received >= 0 AND qty_rejected >= 0 AND qty_received + qty_rejected > 0
        AND qty_returned >= 0 AND qty_invoiced >= 0
      ),
      CONSTRAINT chk_pur_receipt_lines_cost CHECK (unit_cost >= 0)
    );
  `);

  /* ------------------------------ supplier invoices ----------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_invoices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_number varchar(40) NOT NULL UNIQUE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      supplier_invoice_no varchar(100) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      order_id uuid NULL
        REFERENCES ${S}.pur_purchase_orders (id) ON DELETE RESTRICT,
      invoice_date date NOT NULL,
      due_date date NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      match_status varchar(20) NOT NULL DEFAULT 'not_checked',
      override_reason varchar(500) NULL,
      override_by uuid NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      total numeric(18,4) NOT NULL DEFAULT 0,
      price_variance_total numeric(18,4) NOT NULL DEFAULT 0,
      paid_amount numeric(18,4) NOT NULL DEFAULT 0,
      notes varchar(500) NULL,
      journal_entry_id uuid NULL,
      submitted_at timestamptz NULL,
      submitted_by uuid NULL,
      rejected_reason varchar(500) NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      reversed_at timestamptz NULL,
      reversed_by uuid NULL,
      reverse_reason varchar(500) NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_invoices_status CHECK (
        status IN ('draft', 'blocked', 'pending_approval', 'posted', 'reversed', 'cancelled')
      ),
      CONSTRAINT chk_pur_invoices_match CHECK (
        match_status IN ('not_checked', 'matched', 'within_tolerance', 'blocked', 'overridden', 'no_order')
      ),
      CONSTRAINT chk_pur_invoices_amounts CHECK (
        subtotal >= 0 AND tax_total >= 0 AND total >= 0 AND paid_amount >= 0
      )
    );
    CREATE UNIQUE INDEX uq_pur_invoices_supplier_no
      ON ${S}.pur_invoices (supplier_id, supplier_invoice_no)
      WHERE status NOT IN ('reversed', 'cancelled');
    CREATE INDEX idx_pur_invoices_list
      ON ${S}.pur_invoices (status, supplier_id, invoice_date);
    CREATE INDEX idx_pur_invoices_due
      ON ${S}.pur_invoices (due_date) WHERE status = 'posted';

    CREATE TABLE ${S}.pur_invoice_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL
        REFERENCES ${S}.pur_invoices (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      receipt_line_id uuid NULL
        REFERENCES ${S}.pur_goods_receipt_lines (id) ON DELETE RESTRICT,
      order_line_id uuid NULL
        REFERENCES ${S}.pur_purchase_order_lines (id) ON DELETE RESTRICT,
      item_id uuid NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      expense_account_id uuid NULL REFERENCES ${S}.acc_accounts (id) ON DELETE RESTRICT,
      description varchar(300) NULL,
      uom_id uuid NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      net_amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_total numeric(18,4) NOT NULL,
      received_unit_cost numeric(18,4) NULL,
      price_variance numeric(18,4) NOT NULL DEFAULT 0,
      CONSTRAINT uq_pur_invoice_lines_no UNIQUE (invoice_id, line_no),
      CONSTRAINT chk_pur_invoice_lines_qty CHECK (qty > 0),
      CONSTRAINT chk_pur_invoice_lines_target CHECK (
        item_id IS NOT NULL OR expense_account_id IS NOT NULL
      )
    );

    CREATE TABLE ${S}.pur_invoice_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL REFERENCES ${S}.pur_invoices (id) ON DELETE RESTRICT,
      cash_voucher_id uuid NOT NULL
        REFERENCES ${S}.acc_cash_vouchers (id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      voided_at timestamptz NULL,
      CONSTRAINT chk_pur_invoice_payments_amount CHECK (amount > 0)
    );
    CREATE INDEX idx_pur_invoice_payments_invoice
      ON ${S}.pur_invoice_payments (invoice_id) WHERE voided_at IS NULL;

    CREATE TABLE ${S}.pur_match_results (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL
        REFERENCES ${S}.pur_invoices (id) ON DELETE CASCADE,
      invoice_line_id uuid NOT NULL
        REFERENCES ${S}.pur_invoice_lines (id) ON DELETE CASCADE,
      order_line_id uuid NULL,
      receipt_line_id uuid NULL,
      qty_ordered numeric(18,4) NULL,
      qty_received numeric(18,4) NULL,
      qty_invoiced_before numeric(18,4) NULL,
      qty_invoice numeric(18,4) NOT NULL,
      order_price numeric(18,4) NULL,
      receipt_cost numeric(18,4) NULL,
      invoice_price numeric(18,4) NOT NULL,
      qty_variance numeric(18,4) NOT NULL DEFAULT 0,
      price_variance_pct numeric(9,4) NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL,
      message varchar(300) NULL,
      checked_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_pur_match_status CHECK (
        status IN ('matched', 'within_tolerance', 'blocked')
      )
    );
    CREATE INDEX idx_pur_match_invoice ON ${S}.pur_match_results (invoice_id);
  `);

  /* ------------------------------ supplier returns ------------------ */
  await knex.raw(`
    CREATE TABLE ${S}.pur_returns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      return_number varchar(40) NOT NULL UNIQUE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      receipt_id uuid NULL
        REFERENCES ${S}.pur_goods_receipts (id) ON DELETE RESTRICT,
      invoice_id uuid NULL REFERENCES ${S}.pur_invoices (id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      return_date date NOT NULL,
      reason varchar(500) NOT NULL,
      notes varchar(500) NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      total numeric(18,4) NOT NULL DEFAULT 0,
      tax_journal_entry_id uuid NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancel_reason varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_pur_returns_status CHECK (
        status IN ('draft', 'posted', 'cancelled')
      )
    );

    CREATE TABLE ${S}.pur_return_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      return_id uuid NOT NULL REFERENCES ${S}.pur_returns (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      receipt_line_id uuid NOT NULL
        REFERENCES ${S}.pur_goods_receipt_lines (id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      unit_cost numeric(18,4) NOT NULL,
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      net_amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      reason varchar(500) NULL,
      movement_group_id uuid NULL,
      CONSTRAINT uq_pur_return_lines_no UNIQUE (return_id, line_no),
      CONSTRAINT chk_pur_return_lines_qty CHECK (qty > 0)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'pur_return_lines',
    'pur_returns',
    'pur_match_results',
    'pur_invoice_payments',
    'pur_invoice_lines',
    'pur_invoices',
    'pur_goods_receipt_lines',
    'pur_goods_receipts',
  ]) {
    await knex.raw(`DROP TABLE IF EXISTS ${S}.${table} CASCADE`);
  }

  await knex.raw(`
    ALTER TABLE ${S}.pur_purchase_orders DROP CONSTRAINT IF EXISTS fk_pur_orders_rfq;
    ALTER TABLE ${S}.pur_purchase_requests DROP CONSTRAINT IF EXISTS fk_pur_requests_order;
  `);

  for (const table of [
    'pur_rfq_quote_lines',
    'pur_rfq_quotes',
    'pur_rfq_suppliers',
    'pur_rfq_lines',
    'pur_rfqs',
    'pur_purchase_order_lines',
    'pur_purchase_orders',
    'pur_purchase_request_lines',
    'pur_purchase_requests',
    'pur_document_events',
    'pur_settings',
  ]) {
    await knex.raw(`DROP TABLE IF EXISTS ${S}.${table} CASCADE`);
  }

  await knex.raw(`
    DELETE FROM ${S}.apr_policies WHERE document_type LIKE 'pur\\_%';
    ALTER TABLE ${S}.apr_policies DROP CONSTRAINT chk_apr_policies_type;
    ALTER TABLE ${S}.apr_policies ADD CONSTRAINT chk_apr_policies_type CHECK (
      document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count')
    );
    ALTER TABLE ${S}.apr_decisions DROP CONSTRAINT chk_apr_decisions_type;
    ALTER TABLE ${S}.apr_decisions ADD CONSTRAINT chk_apr_decisions_type CHECK (
      document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count')
    );
    ALTER TABLE ${S}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${S}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment'));
  `);
}

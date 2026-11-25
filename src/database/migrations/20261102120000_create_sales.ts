import type { Knex } from 'knex';

const APP = 'app';

/*
 * SAL — corporate customers, credit sales, sales documents and vouchers
 * (SRS د-1). Single restaurant: no tenant_id / RLS. Decisions:
 * - sal_customers are corporate accounts; CRM stays for individuals. A
 *   SAL customer may link to one CRM customer (house account: POS
 *   «on account» sales of that CRM customer count against the SAL limit).
 * - one gapless counter table (sal_number_sequences) for every series.
 * - the receivable balance of an invoice is paid_amount + credited_amount
 *   + written_off_amount against total_amount; the three columns are
 *   recomputed from their child tables in one place (the service).
 * - the aging report is a live query (always exact), not a materialized
 *   view.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.sal_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      default_payment_terms_days smallint NOT NULL DEFAULT 30,
      credit_warning_threshold_pct numeric(5,2) NOT NULL DEFAULT 80,
      due_soon_days smallint NOT NULL DEFAULT 7,
      invoice_approval_required boolean NOT NULL DEFAULT false,
      default_revenue_key varchar(40) NOT NULL DEFAULT 'sales_food_takeaway',
      tax_channel varchar(20) NOT NULL DEFAULT 'takeaway',
      price_discount_approval_pct numeric(5,2) NOT NULL DEFAULT 15,
      override_valid_hours smallint NOT NULL DEFAULT 24,
      max_active_customers integer,
      max_monthly_invoices integer,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_sal_settings_single CHECK (id = 1),
      CONSTRAINT ck_sal_settings_terms CHECK (default_payment_terms_days BETWEEN 0 AND 365),
      CONSTRAINT ck_sal_settings_warn CHECK (credit_warning_threshold_pct BETWEEN 1 AND 100),
      CONSTRAINT ck_sal_settings_disc CHECK (price_discount_approval_pct BETWEEN 0 AND 100)
    );
    INSERT INTO ${APP}.sal_settings (id) VALUES (1);

    CREATE TABLE ${APP}.sal_customers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_no varchar(30) NOT NULL UNIQUE,
      customer_type varchar(12) NOT NULL,
      legal_name_ar varchar(200) NOT NULL,
      legal_name_en varchar(200),
      tax_registration_no varchar(40),
      billing_address jsonb,
      shipping_address jsonb,
      payment_terms_days smallint NOT NULL DEFAULT 30,
      default_currency_code char(3) NOT NULL,
      credit_limit numeric(18,4) NOT NULL DEFAULT 0,
      credit_warning_threshold_pct numeric(5,2) NOT NULL DEFAULT 80,
      sales_rep_user_id uuid REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      collector_user_id uuid REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      status varchar(12) NOT NULL DEFAULT 'active',
      blacklist_reason varchar(500),
      linked_crm_customer_id uuid REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      house_account_enabled boolean NOT NULL DEFAULT false,
      tax_exemption_id uuid REFERENCES ${APP}.tax_invoice_exemptions(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      created_by uuid,
      updated_by uuid,
      CONSTRAINT ck_sal_cust_type CHECK (customer_type IN ('individual','company')),
      CONSTRAINT ck_sal_cust_status CHECK (status IN ('active','inactive','on_hold','blacklisted')),
      CONSTRAINT ck_sal_cust_credit CHECK (credit_limit >= 0),
      CONSTRAINT ck_sal_cust_terms CHECK (payment_terms_days BETWEEN 0 AND 365),
      CONSTRAINT ck_sal_cust_warn CHECK (credit_warning_threshold_pct BETWEEN 1 AND 100)
    );
    CREATE UNIQUE INDEX ux_sal_cust_tax_no ON ${APP}.sal_customers (tax_registration_no)
      WHERE customer_type = 'company' AND tax_registration_no IS NOT NULL;
    CREATE UNIQUE INDEX ux_sal_cust_crm ON ${APP}.sal_customers (linked_crm_customer_id)
      WHERE linked_crm_customer_id IS NOT NULL;
    CREATE INDEX ix_sal_cust_status ON ${APP}.sal_customers (status);
    CREATE INDEX ix_sal_cust_name ON ${APP}.sal_customers (lower(legal_name_ar));

    CREATE TABLE ${APP}.sal_customer_contacts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      full_name varchar(150) NOT NULL,
      role varchar(100),
      phone varchar(30),
      email varchar(150),
      is_primary boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz
    );
    CREATE INDEX ix_sal_contacts_customer ON ${APP}.sal_customer_contacts (customer_id);

    CREATE TABLE ${APP}.sal_credit_holds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      branch_id uuid REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      reason varchar(500) NOT NULL,
      amount_at_override numeric(18,4) NOT NULL,
      max_amount numeric(18,4),
      overridden_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      overridden_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz,
      consumed_at timestamptz,
      consumed_document_type varchar(30),
      consumed_document_id uuid,
      idempotency_key varchar(100),
      CONSTRAINT ck_sal_holds_reason CHECK (char_length(reason) >= 10)
    );
    CREATE INDEX ix_sal_holds_customer ON ${APP}.sal_credit_holds (customer_id, overridden_at DESC);
    CREATE UNIQUE INDEX ux_sal_holds_key ON ${APP}.sal_credit_holds (idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE ${APP}.sal_voucher_types (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(30) NOT NULL UNIQUE,
      name varchar(100) NOT NULL,
      direction varchar(10) NOT NULL,
      numbering_prefix varchar(10) NOT NULL,
      reset_frequency varchar(10) NOT NULL DEFAULT 'yearly',
      auto_approve_max_amount numeric(18,4) NOT NULL DEFAULT 0,
      counter_mapping_key varchar(40) NOT NULL DEFAULT 'accounts_receivable',
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_sal_vt_dir CHECK (direction IN ('receipt','payment')),
      CONSTRAINT ck_sal_vt_freq CHECK (reset_frequency IN ('never','monthly','yearly')),
      CONSTRAINT ck_sal_vt_auto CHECK (auto_approve_max_amount >= 0),
      CONSTRAINT ck_sal_vt_key CHECK (counter_mapping_key IN ('accounts_receivable','customer_deposits','discount_promotions'))
    );
    INSERT INTO ${APP}.sal_voucher_types
      (code, name, direction, numbering_prefix, reset_frequency, auto_approve_max_amount, counter_mapping_key)
    VALUES
      ('RECEIPT', 'Customer receipt', 'receipt', 'RV', 'yearly', 0, 'accounts_receivable'),
      ('DEPOSIT_RECEIPT', 'Customer deposit received', 'receipt', 'DV', 'yearly', 0, 'customer_deposits'),
      ('REFUND', 'Refund of customer credit', 'payment', 'PV', 'yearly', 1000, 'accounts_receivable'),
      ('DEPOSIT_REFUND', 'Deposit refund', 'payment', 'DR', 'yearly', 1000, 'customer_deposits'),
      ('COMPENSATION', 'Compensation to customer', 'payment', 'CP', 'yearly', 200, 'discount_promotions');

    /* one gapless counter table for every series (documents, vouchers, customers) */
    CREATE TABLE ${APP}.sal_number_sequences (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      series_code varchar(40) NOT NULL,
      branch_key varchar(40) NOT NULL,
      period_key varchar(10) NOT NULL,
      last_seq integer NOT NULL DEFAULT 0,
      CONSTRAINT ck_sal_seq_last CHECK (last_seq >= 0),
      CONSTRAINT ux_sal_seq UNIQUE (series_code, branch_key, period_key)
    );

    CREATE TABLE ${APP}.sal_price_agreements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      agreed_price numeric(18,4) NOT NULL,
      base_price_at_creation numeric(18,4) NOT NULL,
      valid_from date NOT NULL,
      valid_to date,
      status varchar(20) NOT NULL DEFAULT 'active',
      approved_by uuid,
      approved_at timestamptz,
      cancelled_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      CONSTRAINT ck_sal_pa_price CHECK (agreed_price >= 0),
      CONSTRAINT ck_sal_pa_status CHECK (status IN ('active','pending_approval','expired','cancelled')),
      CONSTRAINT ck_sal_pa_dates CHECK (valid_to IS NULL OR valid_to >= valid_from)
    );
    CREATE INDEX ix_sal_pa_lookup ON ${APP}.sal_price_agreements (customer_id, item_id, valid_from);

    CREATE TABLE ${APP}.sal_contracts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      contract_no varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      external_operational_contract_id uuid NOT NULL,
      ctr_verified boolean NOT NULL DEFAULT false,
      billing_schedule varchar(20) NOT NULL,
      billing_description varchar(300),
      billing_amount numeric(18,4),
      billing_day smallint,
      tax_group_code varchar(40),
      payment_terms_days smallint NOT NULL DEFAULT 30,
      start_date date NOT NULL,
      end_date date,
      status varchar(12) NOT NULL DEFAULT 'active',
      next_billing_date date,
      last_billed_on date,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      CONSTRAINT ck_sal_con_schedule CHECK (billing_schedule IN ('one_time','milestone','monthly_recurring')),
      CONSTRAINT ck_sal_con_status CHECK (status IN ('active','completed','cancelled')),
      CONSTRAINT ck_sal_con_day CHECK (billing_day IS NULL OR billing_day BETWEEN 1 AND 28),
      CONSTRAINT ck_sal_con_amount CHECK (billing_amount IS NULL OR billing_amount > 0)
    );
    CREATE INDEX ix_sal_con_customer ON ${APP}.sal_contracts (customer_id);
    CREATE INDEX ix_sal_con_external ON ${APP}.sal_contracts (external_operational_contract_id);
    CREATE INDEX ix_sal_con_billing ON ${APP}.sal_contracts (next_billing_date) WHERE status = 'active';

    CREATE TABLE ${APP}.sal_contract_milestones (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      contract_id uuid NOT NULL REFERENCES ${APP}.sal_contracts(id) ON DELETE RESTRICT,
      milestone_ref varchar(100) NOT NULL,
      description varchar(300) NOT NULL,
      amount numeric(18,4) NOT NULL,
      due_date date,
      status varchar(12) NOT NULL DEFAULT 'pending',
      completed_at timestamptz,
      invoice_id uuid,
      CONSTRAINT ck_sal_ms_amount CHECK (amount > 0),
      CONSTRAINT ck_sal_ms_status CHECK (status IN ('pending','billed','blocked')),
      CONSTRAINT ux_sal_ms_ref UNIQUE (contract_id, milestone_ref)
    );

    /* quotes, sales orders, delivery notes */
    CREATE TABLE ${APP}.sal_documents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      doc_type varchar(15) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      doc_no varchar(40) NOT NULL,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      doc_date date NOT NULL,
      valid_until date,
      delivery_date date,
      delivery_address jsonb,
      currency_code char(3) NOT NULL,
      subtotal_amount numeric(18,4) NOT NULL DEFAULT 0,
      service_charge_amount numeric(18,4) NOT NULL DEFAULT 0,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      total_amount numeric(18,4) NOT NULL DEFAULT 0,
      po_reference varchar(100),
      notes varchar(1000),
      source_document_id uuid REFERENCES ${APP}.sal_documents(id) ON DELETE RESTRICT,
      invoice_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_sal_doc_type CHECK (doc_type IN ('quote','order','delivery_note')),
      CONSTRAINT ck_sal_doc_status CHECK (status IN
        ('draft','sent','accepted','rejected','expired','converted','confirmed','partially_delivered','delivered','issued','invoiced','cancelled')),
      CONSTRAINT ux_sal_doc_no UNIQUE (doc_type, branch_id, doc_no)
    );
    CREATE INDEX ix_sal_doc_customer ON ${APP}.sal_documents (customer_id, doc_type, status);
    CREATE INDEX ix_sal_doc_source ON ${APP}.sal_documents (source_document_id);

    CREATE TABLE ${APP}.sal_document_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL REFERENCES ${APP}.sal_documents(id) ON DELETE RESTRICT,
      line_no integer NOT NULL,
      item_id uuid REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      description varchar(300),
      qty numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      discount_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_subtotal numeric(18,4) NOT NULL DEFAULT 0,
      line_service_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_total numeric(18,4) NOT NULL DEFAULT 0,
      tax_group_code varchar(40),
      source_line_id uuid REFERENCES ${APP}.sal_document_lines(id) ON DELETE RESTRICT,
      delivered_qty numeric(18,4) NOT NULL DEFAULT 0,
      invoiced_qty numeric(18,4) NOT NULL DEFAULT 0,
      CONSTRAINT ck_sal_dl_qty CHECK (qty > 0),
      CONSTRAINT ck_sal_dl_price CHECK (unit_price >= 0),
      CONSTRAINT ck_sal_dl_disc CHECK (discount_amount >= 0),
      CONSTRAINT ck_sal_dl_progress CHECK (delivered_qty >= 0 AND invoiced_qty >= 0)
    );
    CREATE INDEX ix_sal_dl_doc ON ${APP}.sal_document_lines (document_id, line_no);

    CREATE TABLE ${APP}.sal_invoices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      invoice_no varchar(40) NOT NULL,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      source_contract_id uuid REFERENCES ${APP}.sal_contracts(id) ON DELETE RESTRICT,
      source_document_id uuid REFERENCES ${APP}.sal_documents(id) ON DELETE RESTRICT,
      billing_period varchar(10),
      status varchar(20) NOT NULL DEFAULT 'draft',
      invoice_date date NOT NULL,
      due_date date NOT NULL,
      payment_terms_days smallint NOT NULL,
      currency_code char(3) NOT NULL,
      subtotal_amount numeric(18,4) NOT NULL DEFAULT 0,
      service_charge_amount numeric(18,4) NOT NULL DEFAULT 0,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      total_amount numeric(18,4) NOT NULL DEFAULT 0,
      paid_amount numeric(18,4) NOT NULL DEFAULT 0,
      credited_amount numeric(18,4) NOT NULL DEFAULT 0,
      written_off_amount numeric(18,4) NOT NULL DEFAULT 0,
      collection_status varchar(15) NOT NULL DEFAULT 'not_due',
      collector_user_id uuid REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      tax_channel varchar(20) NOT NULL,
      revenue_key varchar(40) NOT NULL,
      tax_exemption_id uuid REFERENCES ${APP}.tax_invoice_exemptions(id) ON DELETE RESTRICT,
      tax_calculation_log_id uuid,
      credit_hold_id uuid REFERENCES ${APP}.sal_credit_holds(id) ON DELETE RESTRICT,
      po_reference varchar(100),
      notes varchar(1000),
      e_invoice_id varchar(100),
      e_invoice_status varchar(20),
      journal_entry_id uuid,
      client_generated_id varchar(100),
      submitted_at timestamptz,
      approved_at timestamptz,
      approved_by uuid,
      posted_at timestamptz,
      posted_by uuid,
      voided_at timestamptz,
      voided_by uuid,
      void_reason varchar(500),
      void_approved_by uuid,
      written_off_at timestamptz,
      written_off_by uuid,
      write_off_reason varchar(500),
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_sal_inv_status CHECK (status IN ('draft','pending_approval','approved','posted','reversed','cancelled')),
      CONSTRAINT ck_sal_inv_total CHECK (total_amount >= 0),
      CONSTRAINT ck_sal_inv_settle CHECK (paid_amount >= 0 AND credited_amount >= 0 AND written_off_amount >= 0),
      CONSTRAINT ck_sal_inv_collection CHECK (collection_status IN
        ('not_due','due_soon','overdue','in_collection','written_off','paid')),
      CONSTRAINT ux_sal_inv_no UNIQUE (branch_id, invoice_no)
    );
    CREATE INDEX ix_sal_inv_customer ON ${APP}.sal_invoices (customer_id, status);
    CREATE INDEX ix_sal_inv_collection ON ${APP}.sal_invoices (collection_status, due_date) WHERE status = 'posted';
    CREATE UNIQUE INDEX ux_sal_inv_client ON ${APP}.sal_invoices (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_sal_inv_contract_period ON ${APP}.sal_invoices (source_contract_id, billing_period)
      WHERE source_contract_id IS NOT NULL AND billing_period IS NOT NULL AND status NOT IN ('cancelled','reversed');

    CREATE TABLE ${APP}.sal_invoice_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL REFERENCES ${APP}.sal_invoices(id) ON DELETE RESTRICT,
      line_no integer NOT NULL,
      item_id uuid REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      description varchar(300),
      qty numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      discount_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_subtotal numeric(18,4) NOT NULL DEFAULT 0,
      line_service_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_total numeric(18,4) NOT NULL DEFAULT 0,
      tax_group_code varchar(40),
      tax_rate numeric(9,4),
      price_source varchar(12) NOT NULL DEFAULT 'manual',
      price_agreement_id uuid REFERENCES ${APP}.sal_price_agreements(id) ON DELETE RESTRICT,
      source_document_line_id uuid REFERENCES ${APP}.sal_document_lines(id) ON DELETE RESTRICT,
      CONSTRAINT ck_sal_il_qty CHECK (qty > 0),
      CONSTRAINT ck_sal_il_price CHECK (unit_price >= 0),
      CONSTRAINT ck_sal_il_disc CHECK (discount_amount >= 0),
      CONSTRAINT ck_sal_il_source CHECK (price_source IN ('manual','item','agreement'))
    );
    CREATE INDEX ix_sal_il_invoice ON ${APP}.sal_invoice_lines (invoice_id, line_no);

    CREATE TABLE ${APP}.sal_collection_activities (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL REFERENCES ${APP}.sal_invoices(id) ON DELETE RESTRICT,
      branch_id uuid REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      activity_type varchar(20) NOT NULL,
      promised_pay_date date,
      note varchar(1000),
      reminder_sent_at timestamptz,
      performed_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_sal_ca_type CHECK (activity_type IN ('call','visit','promise_to_pay','written_off'))
    );
    CREATE INDEX ix_sal_ca_invoice ON ${APP}.sal_collection_activities (invoice_id, created_at DESC);
    CREATE INDEX ix_sal_ca_promise ON ${APP}.sal_collection_activities (promised_pay_date)
      WHERE activity_type = 'promise_to_pay' AND reminder_sent_at IS NULL;

    CREATE TABLE ${APP}.sal_receipt_vouchers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      voucher_no varchar(40) NOT NULL,
      voucher_type_id uuid NOT NULL REFERENCES ${APP}.sal_voucher_types(id) ON DELETE RESTRICT,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      voucher_date date NOT NULL,
      amount numeric(18,4) NOT NULL,
      currency_code char(3) NOT NULL,
      payment_method varchar(20) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'draft',
      reference varchar(100),
      notes varchar(500),
      cheque_no varchar(40),
      cheque_bank varchar(100),
      cheque_drawer varchar(150),
      cheque_due_date date,
      cheque_status varchar(20),
      is_reversal boolean NOT NULL DEFAULT false,
      reverses_voucher_id uuid REFERENCES ${APP}.sal_receipt_vouchers(id) ON DELETE RESTRICT,
      reversed_by uuid REFERENCES ${APP}.sal_receipt_vouchers(id) ON DELETE RESTRICT,
      client_generated_id varchar(100),
      journal_entry_id uuid,
      posted_at timestamptz,
      posted_by uuid,
      voided_at timestamptz,
      voided_by uuid,
      void_reason varchar(500),
      void_approved_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      CONSTRAINT ck_sal_rv_amount CHECK (amount > 0),
      CONSTRAINT ck_sal_rv_method CHECK (payment_method IN ('cash','card','wallet','bank_transfer','cheque')),
      CONSTRAINT ck_sal_rv_status CHECK (status IN ('draft','posted','reversed','cancelled')),
      CONSTRAINT ck_sal_rv_cheque CHECK (cheque_status IS NULL OR cheque_status IN
        ('received','pending_deposit','deposited','cleared','bounced','replaced','written_off')),
      CONSTRAINT ux_sal_rv_no UNIQUE (branch_id, voucher_no)
    );
    CREATE INDEX ix_sal_rv_customer ON ${APP}.sal_receipt_vouchers (customer_id, status);
    CREATE UNIQUE INDEX ux_sal_rv_client ON ${APP}.sal_receipt_vouchers (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_sal_rv_cheque ON ${APP}.sal_receipt_vouchers (cheque_status, cheque_due_date)
      WHERE payment_method = 'cheque';

    CREATE TABLE ${APP}.sal_cheque_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      receipt_voucher_id uuid NOT NULL REFERENCES ${APP}.sal_receipt_vouchers(id) ON DELETE RESTRICT,
      from_status varchar(20),
      to_status varchar(20) NOT NULL,
      actor_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      note varchar(500),
      journal_entry_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_sal_ce_voucher ON ${APP}.sal_cheque_events (receipt_voucher_id, created_at);

    CREATE TABLE ${APP}.sal_payment_vouchers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      voucher_no varchar(40) NOT NULL,
      voucher_type_id uuid NOT NULL REFERENCES ${APP}.sal_voucher_types(id) ON DELETE RESTRICT,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      voucher_date date NOT NULL,
      amount numeric(18,4) NOT NULL,
      currency_code char(3) NOT NULL,
      payment_method varchar(20) NOT NULL,
      reason varchar(500) NOT NULL,
      reference varchar(100),
      credit_note_id uuid,
      status varchar(20) NOT NULL DEFAULT 'draft',
      is_reversal boolean NOT NULL DEFAULT false,
      reverses_voucher_id uuid REFERENCES ${APP}.sal_payment_vouchers(id) ON DELETE RESTRICT,
      reversed_by uuid REFERENCES ${APP}.sal_payment_vouchers(id) ON DELETE RESTRICT,
      client_generated_id varchar(100),
      journal_entry_id uuid,
      submitted_at timestamptz,
      approved_by uuid,
      approved_at timestamptz,
      posted_at timestamptz,
      posted_by uuid,
      voided_at timestamptz,
      voided_by uuid,
      void_reason varchar(500),
      void_approved_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      CONSTRAINT ck_sal_pv_amount CHECK (amount > 0),
      CONSTRAINT ck_sal_pv_method CHECK (payment_method IN ('cash','card','wallet','bank_transfer','cheque')),
      CONSTRAINT ck_sal_pv_status CHECK (status IN ('draft','pending_approval','approved','posted','reversed','cancelled')),
      CONSTRAINT ux_sal_pv_no UNIQUE (branch_id, voucher_no)
    );
    CREATE INDEX ix_sal_pv_customer ON ${APP}.sal_payment_vouchers (customer_id, status);
    CREATE UNIQUE INDEX ux_sal_pv_client ON ${APP}.sal_payment_vouchers (client_generated_id)
      WHERE client_generated_id IS NOT NULL;

    CREATE TABLE ${APP}.sal_credit_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      credit_note_no varchar(40) NOT NULL,
      invoice_id uuid NOT NULL REFERENCES ${APP}.sal_invoices(id) ON DELETE RESTRICT,
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      credit_date date NOT NULL,
      reason varchar(500) NOT NULL,
      currency_code char(3) NOT NULL,
      subtotal_amount numeric(18,4) NOT NULL,
      service_charge_amount numeric(18,4) NOT NULL DEFAULT 0,
      tax_amount numeric(18,4) NOT NULL,
      total_amount numeric(18,4) NOT NULL,
      applied_amount numeric(18,4) NOT NULL DEFAULT 0,
      refunded_amount numeric(18,4) NOT NULL DEFAULT 0,
      approved_by uuid,
      approved_at timestamptz,
      posted_at timestamptz,
      posted_by uuid,
      e_invoice_id varchar(100),
      e_invoice_status varchar(20),
      journal_entry_id uuid,
      client_generated_id varchar(100),
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      CONSTRAINT ck_sal_cn_total CHECK (total_amount > 0),
      CONSTRAINT ck_sal_cn_settle CHECK (applied_amount >= 0 AND refunded_amount >= 0 AND applied_amount + refunded_amount <= total_amount),
      CONSTRAINT ck_sal_cn_status CHECK (status IN ('draft','pending_approval','approved','posted','cancelled')),
      CONSTRAINT ux_sal_cn_no UNIQUE (branch_id, credit_note_no)
    );
    CREATE INDEX ix_sal_cn_invoice ON ${APP}.sal_credit_notes (invoice_id);
    CREATE INDEX ix_sal_cn_customer ON ${APP}.sal_credit_notes (customer_id, status);
    CREATE UNIQUE INDEX ux_sal_cn_client ON ${APP}.sal_credit_notes (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    ALTER TABLE ${APP}.sal_payment_vouchers
      ADD CONSTRAINT fk_sal_pv_cn FOREIGN KEY (credit_note_id)
      REFERENCES ${APP}.sal_credit_notes(id) ON DELETE RESTRICT;

    CREATE TABLE ${APP}.sal_credit_note_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      credit_note_id uuid NOT NULL REFERENCES ${APP}.sal_credit_notes(id) ON DELETE RESTRICT,
      invoice_line_id uuid NOT NULL REFERENCES ${APP}.sal_invoice_lines(id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      line_amount numeric(18,4) NOT NULL,
      line_service_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      line_total numeric(18,4) NOT NULL,
      CONSTRAINT ck_sal_cnl_qty CHECK (qty > 0)
    );
    CREATE INDEX ix_sal_cnl_note ON ${APP}.sal_credit_note_lines (credit_note_id);

    /* a credit note reduces its invoice at posting; the rest can move to other invoices */
    CREATE TABLE ${APP}.sal_credit_note_applications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      credit_note_id uuid NOT NULL REFERENCES ${APP}.sal_credit_notes(id) ON DELETE RESTRICT,
      invoice_id uuid NOT NULL REFERENCES ${APP}.sal_invoices(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      applied_by uuid,
      applied_at timestamptz NOT NULL DEFAULT now(),
      voided_at timestamptz,
      CONSTRAINT ck_sal_cna_amount CHECK (amount > 0)
    );
    CREATE INDEX ix_sal_cna_invoice ON ${APP}.sal_credit_note_applications (invoice_id) WHERE voided_at IS NULL;
    CREATE INDEX ix_sal_cna_note ON ${APP}.sal_credit_note_applications (credit_note_id) WHERE voided_at IS NULL;

    CREATE TABLE ${APP}.sal_payment_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      receipt_voucher_id uuid NOT NULL REFERENCES ${APP}.sal_receipt_vouchers(id) ON DELETE RESTRICT,
      invoice_id uuid REFERENCES ${APP}.sal_invoices(id) ON DELETE RESTRICT,
      credit_note_id uuid REFERENCES ${APP}.sal_credit_notes(id) ON DELETE RESTRICT,
      allocated_amount numeric(18,4) NOT NULL,
      allocation_method varchar(12) NOT NULL DEFAULT 'manual',
      allocated_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      allocated_at timestamptz NOT NULL DEFAULT now(),
      voided_at timestamptz,
      voided_by uuid,
      void_reason varchar(500),
      client_generated_id varchar(100),
      CONSTRAINT ck_sal_pa_amount CHECK (allocated_amount > 0),
      CONSTRAINT ck_sal_pa_method CHECK (allocation_method IN ('manual','fifo_auto')),
      CONSTRAINT ck_sal_pa_target CHECK (
        (invoice_id IS NOT NULL AND credit_note_id IS NULL)
        OR (invoice_id IS NULL AND credit_note_id IS NOT NULL)
      )
    );
    CREATE INDEX ix_sal_alloc_voucher ON ${APP}.sal_payment_allocations (receipt_voucher_id) WHERE voided_at IS NULL;
    CREATE INDEX ix_sal_alloc_invoice ON ${APP}.sal_payment_allocations (invoice_id) WHERE voided_at IS NULL;
    CREATE UNIQUE INDEX ux_sal_alloc_client ON ${APP}.sal_payment_allocations (client_generated_id)
      WHERE client_generated_id IS NOT NULL;

    CREATE TABLE ${APP}.sal_alerts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_type varchar(40) NOT NULL,
      severity varchar(10) NOT NULL DEFAULT 'warning',
      customer_id uuid REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      branch_id uuid REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      ref_type varchar(30),
      ref_id uuid,
      message varchar(500) NOT NULL,
      assigned_user_id uuid,
      dedupe_key varchar(150) NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(),
      read_at timestamptz,
      resolved_at timestamptz,
      CONSTRAINT ck_sal_alert_sev CHECK (severity IN ('info','warning','critical'))
    );
    CREATE INDEX ix_sal_alert_open ON ${APP}.sal_alerts (created_at DESC) WHERE resolved_at IS NULL;

    CREATE TABLE ${APP}.sal_audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid,
      entity_type varchar(40) NOT NULL,
      entity_id uuid,
      event_type varchar(50) NOT NULL,
      before_value jsonb,
      after_value jsonb,
      actor_user_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_sal_audit_entity ON ${APP}.sal_audit_events (entity_type, entity_id, created_at DESC);
    CREATE INDEX ix_sal_audit_customer ON ${APP}.sal_audit_events (customer_id, created_at DESC);

    CREATE TABLE ${APP}.sal_idempotency_keys (
      key_hash char(64) PRIMARY KEY,
      scope varchar(60) NOT NULL,
      request_hash char(64) NOT NULL,
      response jsonb,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_sal_idem_created ON ${APP}.sal_idempotency_keys (created_at);

    CREATE TABLE ${APP}.sal_statement_sends (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.sal_customers(id) ON DELETE RESTRICT,
      contact_id uuid REFERENCES ${APP}.sal_customer_contacts(id) ON DELETE RESTRICT,
      email varchar(150) NOT NULL,
      date_from date NOT NULL,
      date_to date NOT NULL,
      format varchar(10) NOT NULL,
      provider varchar(30) NOT NULL,
      status varchar(12) NOT NULL,
      error varchar(500),
      sent_by uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.sal_statement_sends;
    DROP TABLE IF EXISTS ${APP}.sal_idempotency_keys;
    DROP TABLE IF EXISTS ${APP}.sal_audit_events;
    DROP TABLE IF EXISTS ${APP}.sal_alerts;
    DROP TABLE IF EXISTS ${APP}.sal_payment_allocations;
    DROP TABLE IF EXISTS ${APP}.sal_credit_note_applications;
    DROP TABLE IF EXISTS ${APP}.sal_credit_note_lines;
    ALTER TABLE ${APP}.sal_payment_vouchers DROP CONSTRAINT IF EXISTS fk_sal_pv_cn;
    DROP TABLE IF EXISTS ${APP}.sal_credit_notes;
    DROP TABLE IF EXISTS ${APP}.sal_payment_vouchers;
    DROP TABLE IF EXISTS ${APP}.sal_cheque_events;
    DROP TABLE IF EXISTS ${APP}.sal_receipt_vouchers;
    DROP TABLE IF EXISTS ${APP}.sal_collection_activities;
    DROP TABLE IF EXISTS ${APP}.sal_invoice_lines;
    DROP TABLE IF EXISTS ${APP}.sal_invoices;
    DROP TABLE IF EXISTS ${APP}.sal_document_lines;
    DROP TABLE IF EXISTS ${APP}.sal_documents;
    DROP TABLE IF EXISTS ${APP}.sal_contract_milestones;
    DROP TABLE IF EXISTS ${APP}.sal_contracts;
    DROP TABLE IF EXISTS ${APP}.sal_price_agreements;
    DROP TABLE IF EXISTS ${APP}.sal_number_sequences;
    DROP TABLE IF EXISTS ${APP}.sal_voucher_types;
    DROP TABLE IF EXISTS ${APP}.sal_credit_holds;
    DROP TABLE IF EXISTS ${APP}.sal_customer_contacts;
    DROP TABLE IF EXISTS ${APP}.sal_customers;
    DROP TABLE IF EXISTS ${APP}.sal_settings;
  `);
}

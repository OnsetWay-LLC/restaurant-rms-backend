import type { Knex } from 'knex';

const APP = 'app';

/*
 * R2_REPORT_COVERAGE (wave 3).
 *
 * 1. Receivables report views (rpt_v_*): read-only SQL views over the sales
 *    tables, registered in the report catalog by seed 092 as data-driven
 *    definitions (rpt_custom_reports), so each one gets JSON, Excel, CSV,
 *    PDF, Word and print through the N3 writers.
 * 2. Document numbering settings: doc_numbering_settings (prefix, digits,
 *    reset frequency per document type), doc_numbering_counters (last
 *    number per document type and year) and doc_numbering_events (who
 *    changed what). Defaults for the document types of the settings screen
 *    are inserted here (idempotent).
 *
 * No sequences (uuid keys / composite keys). Grants: whoever may write
 * rpt_custom_reports also gets the new tables and views.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.doc_numbering_settings (
      doc_type varchar(20) PRIMARY KEY,
      label_ar varchar(100) NOT NULL,
      label_en varchar(100) NOT NULL,
      prefix varchar(6) NOT NULL,
      digits smallint NOT NULL DEFAULT 6,
      reset_frequency varchar(10) NOT NULL DEFAULT 'yearly',
      sort_order integer NOT NULL DEFAULT 100,
      /* true once the module that issues this document takes its number from DocumentNumberingService */
      wired boolean NOT NULL DEFAULT false,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_doc_num_prefix CHECK (prefix ~ '^[A-Z0-9]{1,6}$'),
      CONSTRAINT ck_doc_num_digits CHECK (digits BETWEEN 3 AND 10),
      CONSTRAINT ck_doc_num_freq CHECK (reset_frequency IN ('yearly', 'never')),
      CONSTRAINT ck_doc_num_type CHECK (doc_type ~ '^[a-z0-9_]{2,20}$')
    );

    CREATE TABLE ${APP}.doc_numbering_counters (
      doc_type varchar(20) NOT NULL REFERENCES ${APP}.doc_numbering_settings(doc_type) ON DELETE RESTRICT,
      /* '2026' for yearly types, '' for types that never reset */
      period_key varchar(10) NOT NULL,
      last_no integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (doc_type, period_key),
      CONSTRAINT ck_doc_num_last CHECK (last_no >= 0)
    );

    CREATE TABLE ${APP}.doc_numbering_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      doc_type varchar(20) NOT NULL,
      actor_user_id uuid,
      change jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_doc_num_events ON ${APP}.doc_numbering_events (doc_type, created_at DESC);

    INSERT INTO ${APP}.doc_numbering_settings (doc_type, label_ar, label_en, prefix, digits, reset_frequency, sort_order)
    VALUES
      ('inv_in', 'سند إدخال', 'Stock receipt voucher', 'IN', 6, 'yearly', 10),
      ('inv_out', 'سند إخراج', 'Stock issue voucher', 'OUT', 6, 'yearly', 20),
      ('inv_transfer', 'تحويل بين مستودعات', 'Warehouse transfer', 'TR', 6, 'yearly', 30),
      ('inv_count', 'جرد', 'Stock count', 'SC', 6, 'yearly', 40),
      ('sal_quote', 'عرض سعر', 'Quotation', 'QT', 6, 'yearly', 50),
      ('sal_order', 'طلب بيع', 'Sales order', 'SO', 6, 'yearly', 60),
      ('sal_contract', 'عقد', 'Contract', 'CT', 6, 'yearly', 70),
      ('sal_invoice', 'فاتورة', 'Invoice', 'INV', 6, 'yearly', 80),
      ('sal_receipt', 'سند قبض', 'Receipt voucher', 'RC', 6, 'yearly', 90),
      ('sal_credit_note', 'إشعار دائن', 'Credit note', 'CN', 6, 'yearly', 100),
      ('sal_delivery_note', 'إشعار تسليم', 'Delivery note', 'DN', 6, 'yearly', 110),
      ('sal_payment', 'سند صرف', 'Payment voucher', 'PV', 6, 'yearly', 120),
      ('pur_request', 'طلب شراء', 'Purchase request', 'PR', 6, 'yearly', 130),
      ('pur_order', 'أمر شراء', 'Purchase order', 'PO', 6, 'yearly', 140),
      ('pur_receipt', 'استلام بضاعة', 'Goods receipt', 'GRN', 6, 'yearly', 150),
      ('pur_invoice', 'فاتورة مشتريات', 'Purchase invoice', 'PINV', 6, 'yearly', 160),
      ('acc_journal', 'قيد يومية', 'Journal entry', 'JE', 6, 'yearly', 170)
    ON CONFLICT (doc_type) DO NOTHING;

    /* ---------------------------- receivables views ---------------------------- */

    CREATE VIEW ${APP}.rpt_v_customer_balances AS
    SELECT c.id AS customer_id, c.customer_no, c.legal_name_ar AS customer_name,
           c.legal_name_en AS customer_name_en, c.status AS customer_status, c.credit_limit,
           x.branch_id, x.currency_code, x.invoiced, x.paid, x.credited, x.written_off,
           x.open_invoices, x.unapplied_credit,
           (x.open_invoices - x.unapplied_credit) AS net_balance,
           x.last_invoice_date, x.last_receipt_date
      FROM (
        SELECT u.customer_id, u.branch_id, u.currency_code,
               SUM(u.invoiced) AS invoiced, SUM(u.paid) AS paid, SUM(u.credited) AS credited,
               SUM(u.written_off) AS written_off, SUM(u.open_invoices) AS open_invoices,
               SUM(u.unapplied_credit) AS unapplied_credit,
               MAX(u.last_invoice_date) AS last_invoice_date, MAX(u.last_receipt_date) AS last_receipt_date
          FROM (
            SELECT i.customer_id, i.branch_id, i.currency_code,
                   i.total_amount AS invoiced, i.paid_amount AS paid, i.credited_amount AS credited,
                   i.written_off_amount AS written_off,
                   (i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount) AS open_invoices,
                   0::numeric AS unapplied_credit,
                   i.invoice_date AS last_invoice_date, NULL::date AS last_receipt_date
              FROM ${APP}.sal_invoices i
             WHERE i.status = 'posted'
            UNION ALL
            SELECT r.customer_id, r.branch_id, r.currency_code,
                   0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
                   r.amount - COALESCE((SELECT SUM(a.allocated_amount)
                                          FROM ${APP}.sal_payment_allocations a
                                         WHERE a.receipt_voucher_id = r.id AND a.voided_at IS NULL), 0),
                   NULL::date, r.voucher_date
              FROM ${APP}.sal_receipt_vouchers r
              JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
             WHERE r.status = 'posted' AND r.is_reversal = false
               AND t.counter_mapping_key = 'accounts_receivable'
            UNION ALL
            SELECT n.customer_id, n.branch_id, n.currency_code,
                   0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
                   n.total_amount - n.applied_amount - n.refunded_amount,
                   NULL::date, NULL::date
              FROM ${APP}.sal_credit_notes n
             WHERE n.status = 'posted'
          ) u
         GROUP BY u.customer_id, u.branch_id, u.currency_code
      ) x
      JOIN ${APP}.sal_customers c ON c.id = x.customer_id;

    CREATE VIEW ${APP}.rpt_v_open_invoices AS
    SELECT i.id AS invoice_id, i.branch_id, i.customer_id, i.invoice_no, i.invoice_date, i.due_date,
           c.customer_no, c.legal_name_ar AS customer_name, i.currency_code,
           i.total_amount, i.paid_amount, i.credited_amount, i.written_off_amount,
           (i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount) AS balance_due,
           GREATEST((CURRENT_DATE - i.due_date), 0) AS days_overdue,
           i.collection_status
      FROM ${APP}.sal_invoices i
      JOIN ${APP}.sal_customers c ON c.id = i.customer_id
     WHERE i.status = 'posted'
       AND (i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount) > 0;

    CREATE VIEW ${APP}.rpt_v_receipt_vouchers AS
    SELECT r.id AS voucher_id, r.branch_id, r.customer_id, r.voucher_no, r.voucher_date,
           c.customer_no, c.legal_name_ar AS customer_name, t.name AS voucher_type,
           r.amount, r.currency_code, r.payment_method, r.status, r.reference,
           r.cheque_no, r.cheque_bank, r.cheque_due_date, r.cheque_status, r.is_reversal
      FROM ${APP}.sal_receipt_vouchers r
      JOIN ${APP}.sal_customers c ON c.id = r.customer_id
      JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id;

    CREATE VIEW ${APP}.rpt_v_customer_cards AS
    SELECT c.id AS customer_id, c.customer_no, c.legal_name_ar AS customer_name,
           c.legal_name_en AS customer_name_en, c.customer_type, c.tax_registration_no,
           c.payment_terms_days, c.credit_limit, c.default_currency_code, c.status,
           c.house_account_enabled, pc.full_name AS contact_name, pc.phone AS contact_phone,
           pc.email AS contact_email,
           COALESCE((SELECT SUM(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount)
                       FROM ${APP}.sal_invoices i
                      WHERE i.customer_id = c.id AND i.status = 'posted'), 0) AS open_balance,
           c.created_at::date AS created_on
      FROM ${APP}.sal_customers c
      LEFT JOIN LATERAL (
        SELECT k.full_name, k.phone, k.email
          FROM ${APP}.sal_customer_contacts k
         WHERE k.customer_id = c.id
         ORDER BY k.is_primary DESC, k.created_at ASC
         LIMIT 1
      ) pc ON true;

    CREATE VIEW ${APP}.rpt_v_receivables_aging AS
    SELECT i.customer_id, i.branch_id, c.customer_no, c.legal_name_ar AS customer_name, i.currency_code,
           COALESCE(SUM(b.bal) FILTER (WHERE b.age <= 0), 0) AS not_due,
           COALESCE(SUM(b.bal) FILTER (WHERE b.age BETWEEN 1 AND 30), 0) AS d1_30,
           COALESCE(SUM(b.bal) FILTER (WHERE b.age BETWEEN 31 AND 60), 0) AS d31_60,
           COALESCE(SUM(b.bal) FILTER (WHERE b.age BETWEEN 61 AND 90), 0) AS d61_90,
           COALESCE(SUM(b.bal) FILTER (WHERE b.age > 90), 0) AS d90_plus,
           COALESCE(SUM(b.bal), 0) AS total
      FROM ${APP}.sal_invoices i
      JOIN ${APP}.sal_customers c ON c.id = i.customer_id
      CROSS JOIN LATERAL (
        SELECT (i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount) AS bal,
               (CURRENT_DATE - i.due_date) AS age
      ) b
     WHERE i.status = 'posted' AND b.bal > 0
     GROUP BY i.customer_id, i.branch_id, c.customer_no, c.legal_name_ar, i.currency_code;

    CREATE VIEW ${APP}.rpt_v_cheque_portfolio AS
    SELECT 'sales_receipt'::text AS source, r.branch_id, r.voucher_no AS document_no, r.cheque_no,
           r.cheque_bank AS bank_name, r.cheque_drawer AS drawer_name, r.cheque_due_date AS due_date,
           r.voucher_date AS received_date, r.amount, r.currency_code,
           r.cheque_status AS status, c.legal_name_ar AS customer_name
      FROM ${APP}.sal_receipt_vouchers r
      JOIN ${APP}.sal_customers c ON c.id = r.customer_id
     WHERE r.payment_method = 'cheque' AND r.status = 'posted' AND r.is_reversal = false
    UNION ALL
    SELECT 'pos'::text, p.branch_id, p.order_id::text, p.cheque_no, p.bank_name, p.drawer_name,
           p.due_date, p.received_at::date, p.amount, p.currency_code, p.status, cu.name
      FROM ${APP}.pos_cheques p
      LEFT JOIN ${APP}.crm_customers cu ON cu.id = p.customer_id;

    CREATE VIEW ${APP}.rpt_v_dormant_customers AS
    SELECT c.id AS customer_id, c.customer_no, c.legal_name_ar AS customer_name, c.status,
           pc.phone AS contact_phone, pc.email AS contact_email,
           l.last_invoice_date, (CURRENT_DATE - l.last_invoice_date) AS days_since_last_invoice,
           -(CURRENT_DATE - l.last_invoice_date) AS dormancy_sort,
           l.invoice_count, l.total_invoiced
      FROM ${APP}.sal_customers c
      JOIN (
        SELECT customer_id, MAX(invoice_date) AS last_invoice_date, COUNT(*) AS invoice_count,
               SUM(total_amount) AS total_invoiced
          FROM ${APP}.sal_invoices
         WHERE status = 'posted'
         GROUP BY customer_id
      ) l ON l.customer_id = c.id
      LEFT JOIN LATERAL (
        SELECT k.phone, k.email
          FROM ${APP}.sal_customer_contacts k
         WHERE k.customer_id = c.id
         ORDER BY k.is_primary DESC, k.created_at ASC
         LIMIT 1
      ) pc ON true
     WHERE c.status IN ('active', 'on_hold');
  `);

  await knex.raw(`
    DO $$
    DECLARE
      r record;
      who text;
    BEGIN
      FOR r IN
        SELECT DISTINCT grantee
          FROM information_schema.table_privileges
         WHERE table_schema = 'app' AND table_name = 'rpt_custom_reports'
           AND privilege_type = 'INSERT' AND grantee <> current_user
      LOOP
        who := CASE WHEN r.grantee = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(r.grantee) END;
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON app.doc_numbering_settings, app.doc_numbering_counters, app.doc_numbering_events TO %s', who);
        EXECUTE format('GRANT SELECT ON app.rpt_v_customer_balances, app.rpt_v_open_invoices, app.rpt_v_receipt_vouchers, app.rpt_v_customer_cards, app.rpt_v_receivables_aging, app.rpt_v_cheque_portfolio, app.rpt_v_dormant_customers TO %s', who);
      END LOOP;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP VIEW IF EXISTS ${APP}.rpt_v_dormant_customers;
    DROP VIEW IF EXISTS ${APP}.rpt_v_cheque_portfolio;
    DROP VIEW IF EXISTS ${APP}.rpt_v_receivables_aging;
    DROP VIEW IF EXISTS ${APP}.rpt_v_customer_cards;
    DROP VIEW IF EXISTS ${APP}.rpt_v_receipt_vouchers;
    DROP VIEW IF EXISTS ${APP}.rpt_v_open_invoices;
    DROP VIEW IF EXISTS ${APP}.rpt_v_customer_balances;
    DELETE FROM ${APP}.rpt_custom_reports WHERE code LIKE 'sal.rv_%';
    DROP TABLE IF EXISTS ${APP}.doc_numbering_events;
    DROP TABLE IF EXISTS ${APP}.doc_numbering_counters;
    DROP TABLE IF EXISTS ${APP}.doc_numbering_settings;
  `);
}

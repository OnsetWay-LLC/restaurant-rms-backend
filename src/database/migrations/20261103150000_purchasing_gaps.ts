import type { Knex } from 'knex';

const S = 'app';

/*
 * PUR gaps (2026-11-03) — additive only.
 *
 *  002 several non-overlapping agreement periods per (supplier, item, unit)
 *      (the "one active row" unique index is replaced by a service check),
 *      the agreed price / difference kept on each purchase order line
 *  003 periodic supplier score snapshots with a documented manual override
 *  004 RFQ supplier answer status "no_response"
 *  009 return suggestions created from rejected quantities
 *  013 allocation by weight (pur_item_weights)
 *  014 foreign-currency invoices and the realized exchange difference of
 *      a payment (BR-PUR-13)
 */
export async function up(knex: Knex): Promise<void> {
  /* ------------------------------ 002 supplier items ---------------- */
  await knex.raw(`
    DROP INDEX IF EXISTS ${S}.uq_pur_supplier_items_active;
    CREATE INDEX IF NOT EXISTS idx_pur_supplier_items_agreement
      ON ${S}.pur_supplier_items (supplier_id, item_id, uom_id) WHERE is_active;

    ALTER TABLE ${S}.pur_purchase_order_lines
      ADD COLUMN IF NOT EXISTS supplier_item_id uuid NULL
        REFERENCES ${S}.pur_supplier_items (id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS agreed_price numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS price_diff numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS price_source varchar(20) NULL;
    ALTER TABLE ${S}.pur_purchase_order_lines
      ADD CONSTRAINT chk_pur_order_lines_price_source CHECK (
        price_source IS NULL OR price_source IN ('agreed', 'agreed_expired', 'manual')
      );
  `);

  /* ------------------------------ 003 supplier scores --------------- */
  await knex.raw(`
    CREATE TABLE ${S}.pur_supplier_scores (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE CASCADE,
      period_from date NOT NULL,
      period_to date NOT NULL,
      receipts integer NOT NULL DEFAULT 0,
      on_time_pct numeric(7,2) NULL,
      reject_pct numeric(7,2) NULL,
      price_adherence_pct numeric(7,2) NULL,
      return_pct numeric(7,2) NULL,
      computed_score numeric(7,2) NULL,
      grade varchar(2) NULL,
      override_score numeric(7,2) NULL,
      override_reason varchar(500) NULL,
      override_by uuid NULL,
      override_at timestamptz NULL,
      alerted_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_pur_supplier_scores_period UNIQUE (supplier_id, period_from, period_to),
      CONSTRAINT chk_pur_supplier_scores_override CHECK (
        override_score IS NULL
        OR (override_reason IS NOT NULL AND override_score >= 0 AND override_score <= 100)
      )
    );
    CREATE INDEX idx_pur_supplier_scores_period
      ON ${S}.pur_supplier_scores (period_to DESC, supplier_id);
  `);

  /* ------------------------------ 004 RFQ no response --------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_rfq_suppliers
      DROP CONSTRAINT IF EXISTS chk_pur_rfq_suppliers_email;
    ALTER TABLE ${S}.pur_rfq_suppliers
      ADD CONSTRAINT chk_pur_rfq_suppliers_email CHECK (
        email_status IN ('not_sent', 'sent', 'failed', 'viewed', 'responded', 'no_response')
      );
  `);

  /* ------------------------------ 009 return suggestions ------------ */
  await knex.raw(`
    CREATE TABLE ${S}.pur_return_suggestions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      receipt_id uuid NOT NULL REFERENCES ${S}.pur_goods_receipts (id) ON DELETE CASCADE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      status varchar(12) NOT NULL DEFAULT 'draft',
      decision_note varchar(500) NULL,
      decided_at timestamptz NULL,
      decided_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT uq_pur_return_suggestions_receipt UNIQUE (receipt_id),
      CONSTRAINT chk_pur_return_suggestions_status CHECK (
        status IN ('draft', 'confirmed', 'dismissed')
      )
    );
    CREATE INDEX idx_pur_return_suggestions_list
      ON ${S}.pur_return_suggestions (status, supplier_id, created_at DESC);

    CREATE TABLE ${S}.pur_return_suggestion_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      suggestion_id uuid NOT NULL REFERENCES ${S}.pur_return_suggestions (id) ON DELETE CASCADE,
      receipt_line_id uuid NOT NULL REFERENCES ${S}.pur_goods_receipt_lines (id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      unit_cost numeric(18,4) NOT NULL DEFAULT 0,
      reject_reason_code varchar(40) NULL,
      reject_reason varchar(500) NULL,
      CONSTRAINT chk_pur_return_suggestion_lines_qty CHECK (qty > 0)
    );
    CREATE INDEX idx_pur_return_suggestion_lines_parent
      ON ${S}.pur_return_suggestion_lines (suggestion_id);
  `);

  /* ------------------------------ 013 weight allocation ------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_landed_costs DROP CONSTRAINT IF EXISTS chk_pur_landed_method;
    ALTER TABLE ${S}.pur_landed_costs
      ADD CONSTRAINT chk_pur_landed_method CHECK (
        allocation_method IN ('value', 'qty', 'weight')
      );

    CREATE TABLE ${S}.pur_item_weights (
      item_id uuid PRIMARY KEY REFERENCES ${S}.inv_items (id) ON DELETE CASCADE,
      weight_per_base_unit numeric(18,6) NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      CONSTRAINT chk_pur_item_weights_positive CHECK (weight_per_base_unit > 0)
    );
  `);

  /* ------------------------------ 014 foreign currency -------------- */
  await knex.raw(`
    ALTER TABLE ${S}.pur_invoices
      ADD COLUMN IF NOT EXISTS currency_code varchar(3) NULL,
      ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,8) NULL,
      ADD COLUMN IF NOT EXISTS exchange_rate_date date NULL,
      ADD COLUMN IF NOT EXISTS exchange_rate_stale boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS original_declared_total numeric(18,4) NULL;

    ALTER TABLE ${S}.pur_invoice_payments
      ADD COLUMN IF NOT EXISTS settlement_rate numeric(18,8) NULL,
      ADD COLUMN IF NOT EXISTS cash_paid numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS fx_diff numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS fx_entry_id uuid NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.pur_invoice_payments
      DROP COLUMN IF EXISTS fx_entry_id,
      DROP COLUMN IF EXISTS fx_diff,
      DROP COLUMN IF EXISTS cash_paid,
      DROP COLUMN IF EXISTS settlement_rate;
    ALTER TABLE ${S}.pur_invoices
      DROP COLUMN IF EXISTS original_declared_total,
      DROP COLUMN IF EXISTS exchange_rate_stale,
      DROP COLUMN IF EXISTS exchange_rate_date,
      DROP COLUMN IF EXISTS exchange_rate,
      DROP COLUMN IF EXISTS currency_code;

    DROP TABLE IF EXISTS ${S}.pur_item_weights;
    UPDATE ${S}.pur_landed_costs SET allocation_method = 'value'
     WHERE allocation_method = 'weight';
    ALTER TABLE ${S}.pur_landed_costs DROP CONSTRAINT IF EXISTS chk_pur_landed_method;
    ALTER TABLE ${S}.pur_landed_costs
      ADD CONSTRAINT chk_pur_landed_method CHECK (allocation_method IN ('value', 'qty'));

    DROP TABLE IF EXISTS ${S}.pur_return_suggestion_lines;
    DROP TABLE IF EXISTS ${S}.pur_return_suggestions;

    UPDATE ${S}.pur_rfq_suppliers SET email_status = 'sent'
     WHERE email_status = 'no_response';
    ALTER TABLE ${S}.pur_rfq_suppliers
      DROP CONSTRAINT IF EXISTS chk_pur_rfq_suppliers_email;
    ALTER TABLE ${S}.pur_rfq_suppliers
      ADD CONSTRAINT chk_pur_rfq_suppliers_email CHECK (
        email_status IN ('not_sent', 'sent', 'failed', 'viewed', 'responded')
      );

    DROP TABLE IF EXISTS ${S}.pur_supplier_scores;

    ALTER TABLE ${S}.pur_purchase_order_lines
      DROP CONSTRAINT IF EXISTS chk_pur_order_lines_price_source;
    ALTER TABLE ${S}.pur_purchase_order_lines
      DROP COLUMN IF EXISTS price_source,
      DROP COLUMN IF EXISTS price_diff,
      DROP COLUMN IF EXISTS agreed_price,
      DROP COLUMN IF EXISTS supplier_item_id;

    DROP INDEX IF EXISTS ${S}.idx_pur_supplier_items_agreement;
    UPDATE ${S}.pur_supplier_items s SET is_active = false
     WHERE s.is_active AND EXISTS (
       SELECT 1 FROM ${S}.pur_supplier_items n
        WHERE n.is_active AND n.supplier_id = s.supplier_id
          AND n.item_id = s.item_id AND n.uom_id = s.uom_id
          AND (n.created_at, n.id) > (s.created_at, s.id));
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pur_supplier_items_active
      ON ${S}.pur_supplier_items (supplier_id, item_id, uom_id) WHERE is_active;
  `);
}

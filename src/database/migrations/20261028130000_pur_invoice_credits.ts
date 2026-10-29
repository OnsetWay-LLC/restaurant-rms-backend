import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * PUR — a return of goods that were already invoiced is a credit from
 * the supplier. The general ledger already carries it (Dr supplier),
 * so the invoice sub-ledger must too, or the invoice is paid in full
 * and the supplier is overpaid.
 *
 *   pur_invoices.credited_amount — the credit applied to the invoice;
 *       open amount = total − paid_amount − credited_amount.
 *   pur_invoice_credits — one row per credit: applied to an invoice, or
 *       unapplied (invoice_id NULL) when the invoice was already paid.
 *
 * Data safety: one new column with a default and one new table. Returns
 * posted before this migration are not back-filled (they cannot be
 * attributed to an invoice with certainty); the supplier reconciliation
 * report shows any difference.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.pur_invoices
      ADD COLUMN IF NOT EXISTS credited_amount numeric(18,4) NOT NULL DEFAULT 0
  `);
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.pur_invoices
      ADD CONSTRAINT chk_pur_invoices_credited CHECK (credited_amount >= 0)
  `);

  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.pur_invoice_credits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.pur_suppliers (id) ON DELETE RESTRICT,
      invoice_id uuid NULL
        REFERENCES ${APP_SCHEMA}.pur_invoices (id) ON DELETE RESTRICT,
      return_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.pur_returns (id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT chk_pur_invoice_credits_amount CHECK (amount > 0)
    );
    CREATE INDEX idx_pur_invoice_credits_invoice
      ON ${APP_SCHEMA}.pur_invoice_credits (invoice_id);
    CREATE INDEX idx_pur_invoice_credits_supplier
      ON ${APP_SCHEMA}.pur_invoice_credits (supplier_id)
      WHERE invoice_id IS NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.pur_invoice_credits`);
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.pur_invoices
      DROP CONSTRAINT IF EXISTS chk_pur_invoices_credited,
      DROP COLUMN IF EXISTS credited_amount
  `);
}

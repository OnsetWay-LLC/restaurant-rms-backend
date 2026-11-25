import type { Knex } from 'knex';

const S = 'app';

/*
 * X5 (2026-11-11): the special tax (الضريبة الخاصة) of a SALE is now charged
 * by the tax engine from the tax-return setup (tax_special_groups / dated
 * rates / menu item tags), so every sales document keeps its own figure:
 *
 *   pos_invoices.special_tax              header (the line figures live in the
 *                                         snapshot: lines[].tax.special_tax_amount)
 *   pos_refunds / pos_refund_lines        what a refund gives back
 *   sal_invoices.special_tax_amount       header (part of tax_amount)
 *   sal_invoice_lines.line_special_tax_amount
 *   sal_credit_notes.special_tax_amount   header (part of tax_amount)
 *   sal_credit_note_lines.line_special_tax_amount
 *
 * line_tax_amount / sales_tax stay the SALES tax only (the output tax ledger
 * reads them); the SAL header tax_amount keeps meaning "all taxes" (sales tax
 * + special tax + bill rounding), exactly as before, so the credit-note and
 * journal maths do not change. Purchasing never carries a special tax.
 * No sequences (nothing new with a serial key).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.pos_invoices
      ADD COLUMN IF NOT EXISTS special_tax numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.pos_refunds
      ADD COLUMN IF NOT EXISTS special_tax_amount numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.pos_refund_lines
      ADD COLUMN IF NOT EXISTS special_tax_amount numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.sal_invoices
      ADD COLUMN IF NOT EXISTS special_tax_amount numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.sal_invoice_lines
      ADD COLUMN IF NOT EXISTS line_special_tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS special_tax_group_code varchar(40) NULL;
    ALTER TABLE ${S}.sal_credit_notes
      ADD COLUMN IF NOT EXISTS special_tax_amount numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.sal_credit_note_lines
      ADD COLUMN IF NOT EXISTS line_special_tax_amount numeric(18,4) NOT NULL DEFAULT 0;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.sal_credit_note_lines DROP COLUMN IF EXISTS line_special_tax_amount;
    ALTER TABLE ${S}.sal_credit_notes DROP COLUMN IF EXISTS special_tax_amount;
    ALTER TABLE ${S}.sal_invoice_lines
      DROP COLUMN IF EXISTS special_tax_group_code,
      DROP COLUMN IF EXISTS line_special_tax_amount;
    ALTER TABLE ${S}.sal_invoices DROP COLUMN IF EXISTS special_tax_amount;
    ALTER TABLE ${S}.pos_refund_lines DROP COLUMN IF EXISTS special_tax_amount;
    ALTER TABLE ${S}.pos_refunds DROP COLUMN IF EXISTS special_tax_amount;
    ALTER TABLE ${S}.pos_invoices DROP COLUMN IF EXISTS special_tax;
  `);
}

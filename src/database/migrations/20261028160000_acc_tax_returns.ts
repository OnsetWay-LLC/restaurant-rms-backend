import type { Knex } from 'knex';

const S = 'app';

/*
 * ACC — the INTERNAL tax return (draft → approved → filing reference
 * typed in by hand). It is not an official filing and there is no
 * integration with the authority's portal.
 *
 *   acc_tax_returns             one row per return (form, book, period)
 *   acc_tax_input_reviews       the accountant's decision on whether the
 *                               input tax of a purchase document may be
 *                               deducted (nothing is deducted by default)
 *
 * New tables only; no data is changed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.acc_tax_returns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      form_code varchar(20) NOT NULL,
      return_type varchar(10) NOT NULL DEFAULT 'regular',
      amends_id uuid NULL REFERENCES ${S}.acc_tax_returns (id) ON DELETE RESTRICT,
      book_branch_id uuid NOT NULL REFERENCES ${S}.acc_books (branch_id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      period_from date NOT NULL,
      period_to date NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'draft',
      manual_inputs jsonb NOT NULL DEFAULT '{}'::jsonb,
      snapshot jsonb NULL,
      snapshot_hash varchar(64) NULL,
      filing_reference varchar(100) NULL,
      filing_recorded_by uuid NULL,
      filing_recorded_at timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      CONSTRAINT chk_acc_tax_returns_form CHECK (form_code IN ('JO_GST', 'JO_SPECIAL')),
      CONSTRAINT chk_acc_tax_returns_type CHECK (return_type IN ('regular', 'amended')),
      CONSTRAINT chk_acc_tax_returns_status CHECK (status IN ('draft', 'approved', 'superseded')),
      CONSTRAINT chk_acc_tax_returns_period CHECK (period_from <= period_to)
    );
    /* one live regular return per form, book and period (amendments aside) */
    CREATE UNIQUE INDEX uq_acc_tax_returns_live
      ON ${S}.acc_tax_returns (form_code, book_branch_id, period_from, period_to)
      WHERE status IN ('draft', 'approved') AND return_type = 'regular';

    CREATE TABLE ${S}.acc_tax_input_reviews (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_type varchar(20) NOT NULL,
      document_id uuid NOT NULL,
      status varchar(12) NOT NULL,
      reason varchar(300) NULL,
      reviewed_by uuid NULL,
      reviewed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_acc_tax_input_reviews_type
        CHECK (document_type IN ('invoice', 'supplier_return')),
      CONSTRAINT chk_acc_tax_input_reviews_status
        CHECK (status IN ('eligible', 'not_eligible')),
      CONSTRAINT uq_acc_tax_input_reviews_doc UNIQUE (document_type, document_id)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.acc_tax_input_reviews;
    DROP TABLE IF EXISTS ${S}.acc_tax_returns;
  `);
}

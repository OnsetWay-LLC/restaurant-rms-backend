import type { Knex } from 'knex';

const APP = 'app';

/*
 * EIN follow-up:
 * - ein_documents.qr_is_final: false while qr_payload is absent or only a
 *   pre-submission value that the authority has not confirmed; true when the
 *   adapter marks it final or the document is accepted. Accepted rows made
 *   before this migration are treated as final by the code (the immutability
 *   trigger forbids a backfill).
 * - source_type 'sal_invoice_void': the full credit note that reverses an
 *   accepted SAL invoice which was voided afterwards.
 * - an index to sum the credit notes of one original invoice.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.ein_documents
      ADD COLUMN IF NOT EXISTS qr_is_final boolean NOT NULL DEFAULT false;

    ALTER TABLE ${APP}.ein_documents DROP CONSTRAINT IF EXISTS ck_ein_doc_source;
    ALTER TABLE ${APP}.ein_documents ADD CONSTRAINT ck_ein_doc_source
      CHECK (source_type IN ('pos_invoice','pos_refund','sal_invoice','sal_credit_note','sal_invoice_void'));

    CREATE INDEX IF NOT EXISTS ix_ein_doc_ref
      ON ${APP}.ein_documents (ref_document_id)
      WHERE ref_document_id IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.ix_ein_doc_ref;

    ALTER TABLE ${APP}.ein_documents DROP CONSTRAINT IF EXISTS ck_ein_doc_source;
    ALTER TABLE ${APP}.ein_documents ADD CONSTRAINT ck_ein_doc_source
      CHECK (source_type IN ('pos_invoice','pos_refund','sal_invoice','sal_credit_note')) NOT VALID;

    ALTER TABLE ${APP}.ein_documents DROP COLUMN IF EXISTS qr_is_final;
  `);
}

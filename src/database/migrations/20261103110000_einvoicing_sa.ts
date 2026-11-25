import type { Knex } from 'knex';

const APP = 'app';

/*
 * EIN - Saudi Arabia (ZATCA) support in the neutral core:
 *
 * - ein_hash_chain: one row per hash chain (country + chain key, for Saudi
 *   Arabia one per ZATCA environment). last_icv / last_hash are the invoice
 *   counter value and the hash of the last document of the chain. The building
 *   transaction locks the row (SELECT ... FOR UPDATE), so ICV and PIH are
 *   gapless and the chain cannot fork. Rows are never deleted (trigger): a
 *   deleted row would restart the chain from the seed hash.
 * - ein_documents.document_hash: hash of the built document (ZATCA invoiceHash).
 * - ein_documents.deadline_at: the instant by which the authority must have the
 *   document (Saudi simplified invoices: issue time + 24 h). The retry policy
 *   keeps trying until it, and the summary report counts documents near / past it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.ein_documents
      ADD COLUMN IF NOT EXISTS document_hash varchar(100),
      ADD COLUMN IF NOT EXISTS deadline_at timestamptz;

    CREATE INDEX IF NOT EXISTS ix_ein_doc_deadline
      ON ${APP}.ein_documents (deadline_at)
      WHERE deadline_at IS NOT NULL AND status IN ('draft','pending','submitted','failed');

    CREATE TABLE IF NOT EXISTS ${APP}.ein_hash_chain (
      country_code varchar(2) NOT NULL,
      chain_key varchar(30) NOT NULL,
      last_icv bigint NOT NULL DEFAULT 0,
      last_hash text NOT NULL,
      updated_at timestamptz,
      PRIMARY KEY (country_code, chain_key),
      CONSTRAINT ck_ein_chain_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_ein_chain_icv CHECK (last_icv >= 0)
    );

    CREATE OR REPLACE FUNCTION ${APP}.ein_hash_chain_guard() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'ein_hash_chain rows cannot be deleted';
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS trg_ein_hash_chain_guard ON ${APP}.ein_hash_chain;
    CREATE TRIGGER trg_ein_hash_chain_guard
      BEFORE DELETE ON ${APP}.ein_hash_chain
      FOR EACH ROW EXECUTE FUNCTION ${APP}.ein_hash_chain_guard();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_ein_hash_chain_guard ON ${APP}.ein_hash_chain;
    DROP TABLE IF EXISTS ${APP}.ein_hash_chain;
    DROP FUNCTION IF EXISTS ${APP}.ein_hash_chain_guard();
    DROP INDEX IF EXISTS ${APP}.ix_ein_doc_deadline;
    ALTER TABLE ${APP}.ein_documents
      DROP COLUMN IF EXISTS deadline_at,
      DROP COLUMN IF EXISTS document_hash;
  `);
}

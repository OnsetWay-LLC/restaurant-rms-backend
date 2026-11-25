import type { Knex } from 'knex';

const APP = 'app';

/*
 * EIN - electronic invoicing (one neutral core + one adapter per country).
 *
 * - ein_country_settings: one row per country; the credentials are one
 *   AES-256-GCM blob (key EIN_SECRET_KEY), the rest is plain config.
 * - ein_documents: one row per (source, kind). The payload that was sent is
 *   kept as text, the uuid and the ICV never change after the first build, so
 *   every resend is the same document for the authority.
 * - ein_sequences: gapless counters (the Jordan ICV). The row is locked by the
 *   transaction that builds the document, so a failed build gives its number
 *   back.
 * - an accepted document is immutable (trigger); rows are never deleted.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.ein_country_settings (
      country_code varchar(2) PRIMARY KEY,
      enabled boolean NOT NULL DEFAULT false,
      environment varchar(12) NOT NULL DEFAULT 'sandbox',
      credentials_enc text,
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      enabled_at timestamptz,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_ein_settings_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_ein_settings_env CHECK (environment IN ('sandbox','production'))
    );

    CREATE TABLE ${APP}.ein_documents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source_type varchar(20) NOT NULL,
      source_id uuid NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      country_code varchar(2) NOT NULL,
      document_kind varchar(12) NOT NULL,
      local_number varchar(60) NOT NULL,
      uuid uuid NOT NULL,
      icv bigint,
      status varchar(12) NOT NULL DEFAULT 'pending',
      submission_attempts integer NOT NULL DEFAULT 0,
      auto_attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz,
      claimed_until timestamptz,
      last_error_code varchar(60),
      last_error_message text,
      request_payload text,
      response_payload jsonb,
      authority_reference varchar(200),
      qr_payload text,
      currency_code varchar(3),
      net_amount numeric(20,9),
      tax_amount numeric(20,9),
      total_amount numeric(20,9),
      ref_document_id uuid REFERENCES ${APP}.ein_documents(id) ON DELETE RESTRICT,
      submitted_at timestamptz,
      accepted_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_ein_doc_source CHECK (source_type IN ('pos_invoice','pos_refund','sal_invoice','sal_credit_note')),
      CONSTRAINT ck_ein_doc_kind CHECK (document_kind IN ('invoice','credit_note')),
      CONSTRAINT ck_ein_doc_status CHECK (status IN ('draft','pending','submitted','accepted','rejected','failed','cancelled')),
      CONSTRAINT ck_ein_doc_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ux_ein_doc_source UNIQUE (source_type, source_id, document_kind),
      CONSTRAINT ux_ein_doc_uuid UNIQUE (uuid)
    );
    CREATE INDEX ix_ein_doc_due ON ${APP}.ein_documents (next_attempt_at)
      WHERE status IN ('pending','submitted');
    CREATE INDEX ix_ein_doc_branch ON ${APP}.ein_documents (branch_id, created_at DESC);
    CREATE INDEX ix_ein_doc_status ON ${APP}.ein_documents (status, country_code);
    CREATE INDEX ix_ein_doc_local ON ${APP}.ein_documents (local_number);

    CREATE TABLE ${APP}.ein_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL REFERENCES ${APP}.ein_documents(id) ON DELETE RESTRICT,
      attempt_no integer NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      outcome varchar(20),
      http_status integer,
      error_code varchar(60),
      error_message text,
      response_excerpt text,
      CONSTRAINT ux_ein_attempt UNIQUE (document_id, attempt_no)
    );

    CREATE TABLE ${APP}.ein_sequences (
      country_code varchar(2) NOT NULL,
      seq_key varchar(30) NOT NULL,
      last_no bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (country_code, seq_key)
    );

    CREATE TABLE ${APP}.ein_audit (
      id bigserial PRIMARY KEY,
      document_id uuid REFERENCES ${APP}.ein_documents(id) ON DELETE RESTRICT,
      country_code varchar(2),
      action varchar(40) NOT NULL,
      actor_user_id uuid,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_ein_audit_doc ON ${APP}.ein_audit (document_id, created_at);

    CREATE FUNCTION ${APP}.ein_documents_guard() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'ein_documents rows cannot be deleted';
      END IF;
      IF OLD.status = 'accepted' THEN
        RAISE EXCEPTION 'an accepted e-invoice document is immutable';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_ein_documents_guard
      BEFORE UPDATE OR DELETE ON ${APP}.ein_documents
      FOR EACH ROW EXECUTE FUNCTION ${APP}.ein_documents_guard();

    CREATE FUNCTION ${APP}.ein_append_only() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION '% is append only', TG_TABLE_NAME;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_ein_audit_append_only
      BEFORE UPDATE OR DELETE ON ${APP}.ein_audit
      FOR EACH ROW EXECUTE FUNCTION ${APP}.ein_append_only();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.ein_audit;
    DROP TABLE IF EXISTS ${APP}.ein_sequences;
    DROP TABLE IF EXISTS ${APP}.ein_attempts;
    DROP TABLE IF EXISTS ${APP}.ein_documents;
    DROP TABLE IF EXISTS ${APP}.ein_country_settings;
    DROP FUNCTION IF EXISTS ${APP}.ein_append_only();
    DROP FUNCTION IF EXISTS ${APP}.ein_documents_guard();
  `);
}

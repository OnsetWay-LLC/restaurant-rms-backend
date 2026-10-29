import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * APR — configurable approvals (owner decision 2026-10-26).
 *
 * - apr_policies: per document type (and optionally per voucher type)
 *   whether approval is required. No row = the old behaviour.
 * - apr_policy_levels: ordered levels; anyone in role_codes (tenant
 *   scope or the document's branch) OR in user_ids may sign the level.
 * - apr_decisions: the signature register — append-only, who signed
 *   (name, username, email, roles, session, ip), when, which level.
 *
 * Vouchers and stock counts get a pending_approval status and the
 * submit / reject columns transfers already have.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.apr_policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_type varchar(30) NOT NULL,
      voucher_type_id uuid NULL
        REFERENCES ${APP_SCHEMA}.inv_voucher_types (id) ON DELETE CASCADE,
      requires_approval boolean NOT NULL DEFAULT true,
      notes varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_apr_policies_type CHECK (
        document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count')
      ),
      CONSTRAINT chk_apr_policies_voucher_type CHECK (
        voucher_type_id IS NULL OR document_type = 'inv_voucher'
      )
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_apr_policies_document
    ON ${APP_SCHEMA}.apr_policies (
      document_type,
      COALESCE(voucher_type_id, '00000000-0000-0000-0000-000000000000'::uuid)
    )
  `);

  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.apr_policy_levels (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      policy_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.apr_policies (id) ON DELETE CASCADE,
      level_no smallint NOT NULL,
      name varchar(100) NULL,
      role_codes text[] NOT NULL DEFAULT '{}',
      user_ids uuid[] NOT NULL DEFAULT '{}',
      CONSTRAINT uq_apr_policy_levels UNIQUE (policy_id, level_no),
      CONSTRAINT chk_apr_policy_levels_no CHECK (level_no BETWEEN 1 AND 5),
      CONSTRAINT chk_apr_policy_levels_who CHECK (
        cardinality(role_codes) + cardinality(user_ids) > 0
      )
    )
  `);

  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.apr_decisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_type varchar(30) NOT NULL,
      document_id uuid NOT NULL,
      document_number varchar(50) NULL,
      branch_id uuid NULL,
      round_no integer NOT NULL,
      level_no smallint NOT NULL,
      total_levels smallint NOT NULL,
      level_name varchar(100) NULL,
      decision varchar(20) NOT NULL,
      is_final boolean NOT NULL DEFAULT false,
      reason varchar(500) NULL,
      matched_by varchar(20) NOT NULL,
      matched_role_code varchar(100) NULL,
      actor_user_id uuid NOT NULL REFERENCES ${APP_SCHEMA}.sec_users (id),
      actor_username varchar(100) NOT NULL,
      actor_full_name varchar(200) NOT NULL,
      actor_email varchar(255) NULL,
      actor_role_codes text[] NOT NULL DEFAULT '{}',
      session_id uuid NULL,
      device_id uuid NULL,
      ip_address varchar(64) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_apr_decisions_type CHECK (
        document_type IN ('inv_voucher', 'trf_transfer', 'inv_stock_count')
      ),
      CONSTRAINT chk_apr_decisions_decision CHECK (
        decision IN ('approved', 'rejected')
      ),
      CONSTRAINT chk_apr_decisions_matched CHECK (
        matched_by IN ('user', 'role', 'permission')
      )
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_apr_decisions_document
    ON ${APP_SCHEMA}.apr_decisions (document_type, document_id, created_at)
  `);

  await knex.raw(`
    CREATE INDEX idx_apr_decisions_actor
    ON ${APP_SCHEMA}.apr_decisions (actor_user_id, created_at)
  `);

  /*
   * A signature is never changed or removed.
   */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.apr_decisions_append_only()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'apr_decisions is append-only';
    END;
    $$
  `);

  await knex.raw(`
    CREATE TRIGGER trg_apr_decisions_append_only
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.apr_decisions
    FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.apr_decisions_append_only()
  `);

  /*
   * Vouchers: draft → pending_approval → posted (or back to draft).
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_vouchers
    ADD COLUMN submitted_at timestamptz NULL,
    ADD COLUMN submitted_by uuid NULL,
    ADD COLUMN rejected_at timestamptz NULL,
    ADD COLUMN rejected_by uuid NULL,
    ADD COLUMN rejection_reason varchar(500) NULL,
    DROP CONSTRAINT chk_inv_vouchers_status,
    ADD CONSTRAINT chk_inv_vouchers_status CHECK (
      status IN ('draft', 'pending_approval', 'posted', 'cancelled', 'reversed')
    )
  `);

  /*
   * Stock counts: open → pending_approval → posted (or back to open).
   * One active count per warehouse still (open or pending).
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_counts
    ADD COLUMN submitted_at timestamptz NULL,
    ADD COLUMN submitted_by uuid NULL,
    ADD COLUMN rejected_at timestamptz NULL,
    ADD COLUMN rejected_by uuid NULL,
    ADD COLUMN rejection_reason varchar(500) NULL,
    DROP CONSTRAINT chk_inv_stock_counts_status,
    ADD CONSTRAINT chk_inv_stock_counts_status CHECK (
      status IN ('open', 'pending_approval', 'posted', 'cancelled')
    )
  `);

  await knex.raw(`DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_inv_stock_counts_open`);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_counts_open
    ON ${APP_SCHEMA}.inv_stock_counts (warehouse_id)
    WHERE status IN ('open', 'pending_approval')
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.inv_stock_counts
    SET status = 'open' WHERE status = 'pending_approval'
  `);

  await knex.raw(`DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_inv_stock_counts_open`);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_stock_counts_open
    ON ${APP_SCHEMA}.inv_stock_counts (warehouse_id)
    WHERE status = 'open'
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_counts
    DROP CONSTRAINT chk_inv_stock_counts_status,
    ADD CONSTRAINT chk_inv_stock_counts_status CHECK (
      status IN ('open', 'posted', 'cancelled')
    ),
    DROP COLUMN submitted_at,
    DROP COLUMN submitted_by,
    DROP COLUMN rejected_at,
    DROP COLUMN rejected_by,
    DROP COLUMN rejection_reason
  `);

  await knex.raw(`
    UPDATE ${APP_SCHEMA}.inv_vouchers
    SET status = 'draft' WHERE status = 'pending_approval'
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_vouchers
    DROP CONSTRAINT chk_inv_vouchers_status,
    ADD CONSTRAINT chk_inv_vouchers_status CHECK (
      status IN ('draft', 'posted', 'cancelled', 'reversed')
    ),
    DROP COLUMN submitted_at,
    DROP COLUMN submitted_by,
    DROP COLUMN rejected_at,
    DROP COLUMN rejected_by,
    DROP COLUMN rejection_reason
  `);

  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.apr_decisions`);
  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.apr_decisions_append_only()`,
  );
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.apr_policy_levels`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.apr_policies`);
}

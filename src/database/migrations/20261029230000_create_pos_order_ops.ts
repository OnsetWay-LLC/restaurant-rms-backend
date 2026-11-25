import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1e — what is left around the order:
 * - table merge (D2: only empty tables): members point to the primary table;
 * - split / merge of bills (D1, D3): children of a split order and the order
 *   a merged one went into;
 * - a payment can be reversed while the order is still open;
 * - remote manager approval (B16): a single-use, time-limited code;
 * - no-sale drawer openings and invoice reprints (stamped copies).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.tbl_tables
      ADD COLUMN merged_into uuid NULL REFERENCES ${APP}.tbl_tables(id) ON DELETE RESTRICT;

    ALTER TABLE ${APP}.pos_orders
      ADD COLUMN parent_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      ADD COLUMN split_label varchar(60) NULL,
      ADD COLUMN merged_into_order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT;
    CREATE INDEX ix_pos_orders_parent ON ${APP}.pos_orders (parent_order_id) WHERE parent_order_id IS NOT NULL;

    ALTER TABLE ${APP}.pos_payments
      ADD COLUMN voided_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      ADD COLUMN voided_at timestamptz NULL,
      ADD COLUMN void_reason text NULL;

    CREATE TABLE ${APP}.pos_remote_approval_codes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      permission varchar(100) NOT NULL,
      code_hash char(64) NOT NULL,
      issued_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      note varchar(200) NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_pos_remote_codes_lookup
      ON ${APP}.pos_remote_approval_codes (code_hash, branch_id) WHERE used_at IS NULL;

    CREATE TABLE ${APP}.pos_drawer_openings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      terminal_id uuid NOT NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      shift_id uuid NOT NULL REFERENCES ${APP}.ses_shifts(id) ON DELETE RESTRICT,
      user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      reason varchar(200) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_pos_drawer_openings_shift ON ${APP}.pos_drawer_openings (shift_id);

    CREATE TABLE ${APP}.pos_invoice_reprints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL REFERENCES ${APP}.pos_invoices(id) ON DELETE RESTRICT,
      reprint_no integer NOT NULL,
      user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      terminal_id uuid NULL REFERENCES ${APP}.pos_terminals(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_pos_invoice_reprints UNIQUE (invoice_id, reprint_no)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_invoice_reprints;
    DROP TABLE IF EXISTS ${APP}.pos_drawer_openings;
    DROP TABLE IF EXISTS ${APP}.pos_remote_approval_codes;
    ALTER TABLE ${APP}.pos_payments
      DROP COLUMN IF EXISTS void_reason,
      DROP COLUMN IF EXISTS voided_at,
      DROP COLUMN IF EXISTS voided_by;
    DROP INDEX IF EXISTS ${APP}.ix_pos_orders_parent;
    ALTER TABLE ${APP}.pos_orders
      DROP COLUMN IF EXISTS merged_into_order_id,
      DROP COLUMN IF EXISTS split_label,
      DROP COLUMN IF EXISTS parent_order_id;
    ALTER TABLE ${APP}.tbl_tables DROP COLUMN IF EXISTS merged_into;
  `);
}

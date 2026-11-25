import type { Knex } from 'knex';

const S = 'app';

/*
 * FR-PUR-004 — a supplier may attach a file (PDF / image / Excel / Word)
 * to its answer, or answer with a file only. The files stay linked to
 * (RFQ, supplier), so the staff's own "record quote" never loses them.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.pur_rfq_attachments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rfq_id uuid NOT NULL REFERENCES ${S}.pur_rfqs (id) ON DELETE CASCADE,
      supplier_id uuid NOT NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      file_name varchar(255) NOT NULL,
      stored_path varchar(500) NOT NULL,
      content_type varchar(120) NOT NULL,
      size_bytes integer NOT NULL,
      uploaded_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_pur_rfq_attachments_size CHECK (size_bytes > 0)
    );
    CREATE INDEX idx_pur_rfq_attachments_rfq
      ON ${S}.pur_rfq_attachments (rfq_id, supplier_id);

    ALTER TABLE ${S}.pur_rfq_quotes
      ADD COLUMN IF NOT EXISTS quote_mode varchar(10) NOT NULL DEFAULT 'lines',
      ADD COLUMN IF NOT EXISTS total_amount numeric(18,4) NULL;
    ALTER TABLE ${S}.pur_rfq_quotes
      ADD CONSTRAINT chk_pur_rfq_quotes_mode
      CHECK (quote_mode IN ('lines', 'file', 'both'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.pur_rfq_quotes
      DROP CONSTRAINT IF EXISTS chk_pur_rfq_quotes_mode,
      DROP COLUMN IF EXISTS quote_mode,
      DROP COLUMN IF EXISTS total_amount;
    DROP TABLE IF EXISTS ${S}.pur_rfq_attachments;
  `);
}

import type { Knex } from 'knex';

const S = 'app';

/*
 * Sales invoices move stock: every posted invoice issues the recipe
 * ingredients of its menu items (cost of sales, IAS 2 par. 34). The
 * movements are linked to the invoice line, so a void can reverse them
 * and a credit note that takes the goods back can restock at their cost.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.sal_invoice_line_stock (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id uuid NOT NULL REFERENCES ${S}.sal_invoices (id) ON DELETE RESTRICT,
      invoice_line_id uuid NOT NULL REFERENCES ${S}.sal_invoice_lines (id) ON DELETE RESTRICT,
      inventory_item_id uuid NOT NULL,
      warehouse_id uuid NOT NULL,
      movement_id uuid NOT NULL,
      batch_id uuid NULL,
      location_id uuid NULL,
      qty numeric(18,4) NOT NULL,
      total_cost numeric(18,4) NULL,
      restocked_qty numeric(18,4) NOT NULL DEFAULT 0,
      reversed_movement_id uuid NULL,
      reversed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_sal_ils_invoice ON ${S}.sal_invoice_line_stock (invoice_id);
    CREATE INDEX ix_sal_ils_line ON ${S}.sal_invoice_line_stock (invoice_line_id);

    ALTER TABLE ${S}.sal_credit_notes
      ADD COLUMN IF NOT EXISTS goods_returned boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS goods_condition varchar(10) NOT NULL DEFAULT 'good';
    ALTER TABLE ${S}.sal_credit_notes
      ADD CONSTRAINT chk_sal_credit_notes_condition
      CHECK (goods_condition IN ('good', 'damaged'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.sal_credit_notes
      DROP CONSTRAINT IF EXISTS chk_sal_credit_notes_condition,
      DROP COLUMN IF EXISTS goods_condition,
      DROP COLUMN IF EXISTS goods_returned;
    DROP TABLE IF EXISTS ${S}.sal_invoice_line_stock;
  `);
}

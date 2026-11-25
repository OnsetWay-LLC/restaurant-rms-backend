import type { Knex } from 'knex';

const S = 'app';

/*
 * Free goods on a supplier invoice: the line's qty is what is paid for,
 * free_qty comes on top. The receipt may have been posted at the full
 * price, so the invoice posts a cost adjustment; every adjustment is
 * recorded here (stock valuation follows the item's average cost, which
 * the adjustment lowers).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.pur_invoice_lines
      ADD COLUMN IF NOT EXISTS free_qty numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS free_cost_adjustment numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.pur_invoice_lines
      ADD CONSTRAINT chk_pur_invoice_lines_free_qty CHECK (free_qty >= 0);

    CREATE TABLE ${S}.inv_cost_adjustments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL,
      source_type varchar(40) NOT NULL,
      source_id uuid NOT NULL,
      source_line_id uuid NULL,
      total_amount numeric(18,4) NOT NULL,
      inventory_amount numeric(18,4) NOT NULL,
      cogs_amount numeric(18,4) NOT NULL,
      qty_basis numeric(18,4) NOT NULL,
      avg_before numeric(18,4) NOT NULL,
      avg_after numeric(18,4) NOT NULL,
      journal_entry_id uuid NULL,
      reversed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_inv_cost_adj_source ON ${S}.inv_cost_adjustments (source_id);
    CREATE INDEX ix_inv_cost_adj_item ON ${S}.inv_cost_adjustments (item_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.inv_cost_adjustments;
    ALTER TABLE ${S}.pur_invoice_lines
      DROP CONSTRAINT IF EXISTS chk_pur_invoice_lines_free_qty,
      DROP COLUMN IF EXISTS free_cost_adjustment,
      DROP COLUMN IF EXISTS free_qty;
  `);
}

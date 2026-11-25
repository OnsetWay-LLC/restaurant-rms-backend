import type { Knex } from 'knex';

const S = 'app';

/*
 * Free goods on a sales invoice: the line's qty is what the customer
 * pays for (revenue and tax are on it alone); free_qty is extra goods
 * that leave stock at cost, to cost of sales or to promotion expense
 * (an accountant's setting, audited).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.sal_invoice_lines
      ADD COLUMN IF NOT EXISTS free_qty numeric(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE ${S}.sal_invoice_lines
      ADD CONSTRAINT chk_sal_invoice_lines_free_qty CHECK (free_qty >= 0);

    ALTER TABLE ${S}.sal_invoice_line_stock
      ADD COLUMN IF NOT EXISTS is_free boolean NOT NULL DEFAULT false;

    ALTER TABLE ${S}.sal_settings
      ADD COLUMN IF NOT EXISTS free_goods_cost_account varchar(30) NOT NULL DEFAULT 'cogs';
    ALTER TABLE ${S}.sal_settings
      ADD CONSTRAINT chk_sal_settings_free_goods_account
      CHECK (free_goods_cost_account IN ('cogs', 'promotion_expense'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.sal_settings
      DROP CONSTRAINT IF EXISTS chk_sal_settings_free_goods_account,
      DROP COLUMN IF EXISTS free_goods_cost_account;
    ALTER TABLE ${S}.sal_invoice_line_stock DROP COLUMN IF EXISTS is_free;
    ALTER TABLE ${S}.sal_invoice_lines
      DROP CONSTRAINT IF EXISTS chk_sal_invoice_lines_free_qty,
      DROP COLUMN IF EXISTS free_qty;
  `);
}

import type { Knex } from 'knex';

const S = 'app';

/*
 * A return of goods to the supplier is its own movement type
 * (supplier_return): it is shown as an issue voucher and is posted by
 * the purchase return, never created by hand.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.inv_stock_movements DROP CONSTRAINT IF EXISTS chk_inv_stock_movements_type;
    ALTER TABLE ${S}.inv_stock_movements ADD CONSTRAINT chk_inv_stock_movements_type
      CHECK (movement_type IN (
        'receive', 'issue', 'transfer', 'adjustment', 'waste', 'count',
        'production', 'supplier_return'
      ));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.inv_stock_movements DROP CONSTRAINT IF EXISTS chk_inv_stock_movements_type;
    ALTER TABLE ${S}.inv_stock_movements ADD CONSTRAINT chk_inv_stock_movements_type
      CHECK (movement_type IN (
        'receive', 'issue', 'transfer', 'adjustment', 'waste', 'count', 'production'
      ));
  `);
}

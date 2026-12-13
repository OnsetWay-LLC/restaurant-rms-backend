import type { Knex } from 'knex';

/*
 * B31/B30: a stable diff_code on supplier statement lines (the frontend
 * translates it) and per-language names for the goods-receipt reject reasons.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.pur_supplier_statement_lines
      ADD COLUMN IF NOT EXISTS diff_code varchar(40) NULL;
    ALTER TABLE app.pur_reject_reasons
      ADD COLUMN IF NOT EXISTS names jsonb NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.pur_reject_reasons DROP COLUMN IF EXISTS names;
    ALTER TABLE app.pur_supplier_statement_lines DROP COLUMN IF EXISTS diff_code;
  `);
}

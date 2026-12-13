import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.pur_supplier_statement_lines
      ADD COLUMN IF NOT EXISTS diff_code varchar(40);
    ALTER TABLE app.pur_reject_reasons
      ADD COLUMN IF NOT EXISTS names jsonb;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.pur_supplier_statement_lines DROP COLUMN IF EXISTS diff_code;
    ALTER TABLE app.pur_reject_reasons DROP COLUMN IF EXISTS names;
  `);
}

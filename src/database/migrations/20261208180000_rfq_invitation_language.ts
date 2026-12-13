import type { Knex } from 'knex';

/* B28: the language an RFQ invitation was sent in (the public page opens in it). */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.pur_rfq_suppliers
      ADD COLUMN IF NOT EXISTS language varchar(5) NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_rfq_suppliers DROP COLUMN IF EXISTS language;`,
  );
}

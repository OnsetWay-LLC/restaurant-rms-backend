import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_rfq_suppliers ADD COLUMN IF NOT EXISTS email_error varchar(100) NULL`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_rfq_suppliers DROP COLUMN IF EXISTS email_error`,
  );
}

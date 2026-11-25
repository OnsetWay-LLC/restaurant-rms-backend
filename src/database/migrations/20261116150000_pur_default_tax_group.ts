import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_settings ADD COLUMN IF NOT EXISTS default_tax_group_code varchar(40) NULL`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_settings DROP COLUMN IF EXISTS default_tax_group_code`,
  );
}

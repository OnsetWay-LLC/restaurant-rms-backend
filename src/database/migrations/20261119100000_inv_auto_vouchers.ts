import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Every direct stock movement (issue / waste / adjustment / opening
 * receipt from the movements screen) now gets its own posted in / out
 * voucher automatically, in the same transaction. The owner can switch
 * this off with inv_settings.auto_voucher_for_movements.
 * inv_vouchers.is_automatic marks the vouchers made this way.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_settings', (t) => {
    t.boolean('auto_voucher_for_movements').notNullable().defaultTo(true);
  });

  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_vouchers', (t) => {
    t.boolean('is_automatic').notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_vouchers', (t) => {
    t.dropColumn('is_automatic');
  });

  await knex.schema.withSchema(APP_SCHEMA).alterTable('inv_settings', (t) => {
    t.dropColumn('auto_voucher_for_movements');
  });
}

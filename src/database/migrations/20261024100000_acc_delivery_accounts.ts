import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC-ENT — every delivery company has its own accounts in the book of
 * every branch it works with (collections receivable + commission
 * expense), so its entries are kept in that branch's chart. They
 * replace the single accounts on dlv_providers (emptied by the
 * previous migration).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_delivery_accounts', (t) => {
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');
      t.uuid('receivable_account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');
      t.uuid('commission_expense_account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('updated_by').nullable();
      t.primary(['provider_id', 'book_branch_id']);
    });

  await knex.schema.withSchema(APP_SCHEMA).alterTable('dlv_providers', (t) => {
    t.dropColumn('receivable_account_id');
    t.dropColumn('commission_expense_account_id');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('dlv_providers', (t) => {
    t.uuid('receivable_account_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`);
    t.uuid('commission_expense_account_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`);
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_delivery_accounts');
}

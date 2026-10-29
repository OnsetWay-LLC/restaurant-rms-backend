import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Checklist item #7 (2026-10-27) — receipt / payment vouchers (سندات
 * القبض والصرف). Money vouchers at the full amount (tax included); they
 * are not stock vouchers. Each one posts a journal entry
 * (entry_type receipt / payment) and is voided by reversing it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment'));
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_cash_vouchers', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('voucher_number', 30).notNullable();
      t.string('kind', 10).notNullable();
      t.date('voucher_date').notNullable();
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('RESTRICT');
      t.uuid('cash_account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');
      t.uuid('counter_account_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');
      t.string('party_type', 20).notNullable();
      t.uuid('party_id').nullable();
      t.decimal('amount', 18, 4).notNullable();
      t.string('payment_method', 20).nullable();
      t.string('reference', 100).nullable();
      t.string('description', 500).nullable();
      t.uuid('journal_entry_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_journal_entries`)
        .onDelete('RESTRICT');
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.unique(['book_branch_id', 'voucher_number'], {
        indexName: 'uq_acc_cash_vouchers_number',
      });
      t.index(['book_branch_id', 'voucher_date'], 'idx_acc_cash_vouchers_date');
      t.index(['party_type', 'party_id'], 'idx_acc_cash_vouchers_party');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_cash_vouchers
    ADD CONSTRAINT chk_acc_cash_vouchers_kind CHECK (kind IN ('receipt', 'payment')),
    ADD CONSTRAINT chk_acc_cash_vouchers_party CHECK (party_type IN ('supplier', 'delivery_provider', 'customer', 'employee', 'account')),
    ADD CONSTRAINT chk_acc_cash_vouchers_amount CHECK (amount > 0),
    ADD CONSTRAINT chk_acc_cash_vouchers_method CHECK (payment_method IS NULL OR payment_method IN ('cash', 'bank_transfer', 'cheque', 'card', 'wallet'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_cash_voucher_sequences', (t) => {
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP_SCHEMA}.acc_books`)
        .onDelete('CASCADE');
      t.string('kind', 10).notNullable();
      t.integer('last_number').notNullable().defaultTo(0);
      t.primary(['book_branch_id', 'kind']);
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_cash_voucher_sequences');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_cash_vouchers');
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance'));
  `);
}

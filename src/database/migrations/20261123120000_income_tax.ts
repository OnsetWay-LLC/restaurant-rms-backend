import type { Knex } from 'knex';

const APP = 'app';
const EXPENSE_KEY = 'income_tax_expense';
const PAYABLE_KEY = 'income_tax_payable';
const GROUP_CODE = '6901';
const EXPENSE_CODE = '6901001';
const PAYABLE_CODE = '2102002';

const GROUP_NAMES = {
  ar: 'ضريبة الدخل',
  en: 'Income tax',
  zh: '所得税',
  de: 'Ertragsteuer',
  es: 'Impuesto sobre la renta',
  pt: 'Imposto de renda',
  it: 'Imposta sul reddito',
  fr: 'Impôt sur le revenu',
  tr: 'Gelir vergisi',
};
const EXPENSE_NAMES = {
  ar: 'مصروف ضريبة الدخل',
  en: 'Income tax expense',
  zh: '所得税费用',
  de: 'Ertragsteueraufwand',
  es: 'Gasto por impuesto sobre la renta',
  pt: 'Despesa de imposto de renda',
  it: 'Spesa per imposta sul reddito',
  fr: "Charge d'impôt sur le revenu",
  tr: 'Gelir vergisi gideri',
};

interface BookRow {
  branch_id: string;
}

interface AccountRow {
  id: string;
  account_type: string;
  normal_balance: string;
  statement: string;
}

/*
 * Income tax (internal return, approval books Dr income tax expense /
 * Cr income tax payable):
 *  - acc_income_tax_settings: the rates of a book (set by the accountant)
 *  - acc_income_tax_returns: one return per period
 *  - the two system accounts in every auto / semi book that already
 *    exists (new books get them from the template): 6901 ضريبة الدخل /
 *    6901001 مصروف ضريبة الدخل (key income_tax_expense) and the existing
 *    2102002 ضريبة الدخل المستحقة takes the key income_tax_payable.
 *    Scratch books are left to the accountant, who maps them himself.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP)
    .createTable('acc_income_tax_settings', (t) => {
      t.uuid('book_branch_id')
        .primary()
        .references('branch_id')
        .inTable(`${APP}.acc_books`)
        .onDelete('RESTRICT');
      t.decimal('income_tax_rate', 7, 4).nullable();
      t.decimal('national_contribution_rate', 7, 4).nullable();
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.schema
    .withSchema(APP)
    .createTable('acc_income_tax_returns', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('book_branch_id')
        .notNullable()
        .references('branch_id')
        .inTable(`${APP}.acc_books`)
        .onDelete('RESTRICT');
      t.date('period_from').notNullable();
      t.date('period_to').notNullable();
      t.string('status', 20).notNullable().defaultTo('draft');
      t.decimal('accounting_profit', 18, 4).notNullable();
      t.jsonb('adjustments').notNullable().defaultTo('[]');
      t.decimal('additions_total', 18, 4).notNullable();
      t.decimal('deductions_total', 18, 4).notNullable();
      t.decimal('taxable_before_losses', 18, 4).notNullable();
      t.decimal('loss_carried_forward', 18, 4).notNullable().defaultTo(0);
      t.decimal('loss_used', 18, 4).notNullable().defaultTo(0);
      t.decimal('taxable_profit', 18, 4).notNullable();
      t.decimal('loss_for_year', 18, 4).notNullable().defaultTo(0);
      t.decimal('loss_to_carry', 18, 4).notNullable().defaultTo(0);
      t.decimal('income_tax_rate', 7, 4).notNullable();
      t.decimal('income_tax', 18, 4).notNullable();
      t.decimal('national_contribution_rate', 7, 4).notNullable().defaultTo(0);
      t.decimal('national_contribution', 18, 4).notNullable().defaultTo(0);
      t.decimal('total_tax', 18, 4).notNullable();
      t.decimal('advance_payments', 18, 4).notNullable().defaultTo(0);
      t.decimal('net_payable', 18, 4).notNullable();
      t.string('notes', 500).nullable();
      t.uuid('journal_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP}.acc_journal_entries`)
        .onDelete('RESTRICT');
      t.uuid('reversal_entry_id')
        .nullable()
        .references('id')
        .inTable(`${APP}.acc_journal_entries`)
        .onDelete('RESTRICT');
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('approved_by').nullable();
      t.timestamp('approved_at', { useTz: true }).nullable();
      t.uuid('voided_by').nullable();
      t.timestamp('voided_at', { useTz: true }).nullable();
      t.string('void_reason', 300).nullable();
      t.index(['book_branch_id', 'period_to'], 'idx_acc_income_tax_period');
    });

  await knex.raw(`
    ALTER TABLE ${APP}.acc_income_tax_returns
      ADD CONSTRAINT chk_acc_income_tax_status
      CHECK (status IN ('draft', 'approved', 'voided'));
    ALTER TABLE ${APP}.acc_income_tax_returns
      ADD CONSTRAINT chk_acc_income_tax_range CHECK (period_from <= period_to);
  `);

  const books = await knex<BookRow>('acc_books')
    .withSchema(APP)
    .select('branch_id')
    .whereNot('mode', 'scratch');

  for (const book of books) {
    const bookId = book.branch_id;

    /* the payable account: 2102002 takes the key */
    const payable = await knex('acc_accounts')
      .withSchema(APP)
      .where({ book_branch_id: bookId, code: PAYABLE_CODE })
      .whereNull('system_key')
      .first<{ id: string } | undefined>('id');

    if (payable) {
      await knex('acc_accounts')
        .withSchema(APP)
        .where({ id: payable.id })
        .update({ system_key: PAYABLE_KEY, is_system: true });
      await upsertMapping(knex, bookId, PAYABLE_KEY, payable.id);
    }

    /* the expense account: 6901 group + 6901001 */
    const mapped = await knex('acc_account_mappings')
      .withSchema(APP)
      .where({ book_branch_id: bookId, mapping_key: EXPENSE_KEY })
      .first<{ id: string } | undefined>();

    if (mapped) continue;

    const level2 = await knex('acc_accounts')
      .withSchema(APP)
      .select('id', 'account_type', 'normal_balance', 'statement')
      .where({ book_branch_id: bookId, code: '69', level: 2 })
      .first<AccountRow | undefined>();

    if (!level2) continue;

    let group = await knex('acc_accounts')
      .withSchema(APP)
      .select('id', 'account_type', 'normal_balance', 'statement')
      .where({ book_branch_id: bookId, code: GROUP_CODE })
      .first<AccountRow | undefined>();

    if (!group) {
      const inserted = await knex('acc_accounts')
        .withSchema(APP)
        .insert({
          book_branch_id: bookId,
          code: GROUP_CODE,
          name: GROUP_NAMES.ar,
          names: JSON.stringify(GROUP_NAMES),
          account_type: level2.account_type,
          normal_balance: level2.normal_balance,
          statement: level2.statement,
          parent_account_id: level2.id,
          level: 3,
          is_postable: false,
          is_system: true,
          type_code: GROUP_CODE,
          is_other: false,
          is_active: true,
        })
        .returning(['id', 'account_type', 'normal_balance', 'statement']);

      group = inserted[0] as AccountRow;
    }

    const account = await knex('acc_accounts')
      .withSchema(APP)
      .insert({
        book_branch_id: bookId,
        code: EXPENSE_CODE,
        name: EXPENSE_NAMES.ar,
        names: JSON.stringify(EXPENSE_NAMES),
        account_type: group.account_type,
        normal_balance: group.normal_balance,
        statement: group.statement,
        parent_account_id: group.id,
        level: 4,
        is_postable: true,
        is_system: true,
        system_key: EXPENSE_KEY,
        type_code: GROUP_CODE,
        is_other: false,
        is_active: true,
      })
      .returning('id');

    await upsertMapping(
      knex,
      bookId,
      EXPENSE_KEY,
      (account[0] as { id: string }).id,
    );
  }
}

async function upsertMapping(
  knex: Knex,
  bookId: string,
  key: string,
  accountId: string,
): Promise<void> {
  const existing = await knex('acc_account_mappings')
    .withSchema(APP)
    .where({ book_branch_id: bookId, mapping_key: key })
    .first<{ id: string } | undefined>();

  if (existing) return;

  await knex('acc_account_mappings').withSchema(APP).insert({
    book_branch_id: bookId,
    mapping_key: key,
    account_id: accountId,
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).dropTableIfExists('acc_income_tax_returns');
  await knex.schema
    .withSchema(APP)
    .dropTableIfExists('acc_income_tax_settings');

  await knex('acc_account_mappings')
    .withSchema(APP)
    .whereIn('mapping_key', [EXPENSE_KEY, PAYABLE_KEY])
    .del();
  await knex('acc_accounts')
    .withSchema(APP)
    .where({ code: EXPENSE_CODE, system_key: EXPENSE_KEY })
    .del();
  await knex('acc_accounts')
    .withSchema(APP)
    .where({ code: GROUP_CODE, level: 3 })
    .del();
  await knex('acc_accounts')
    .withSchema(APP)
    .where({ code: PAYABLE_CODE, system_key: PAYABLE_KEY })
    .update({ system_key: null, is_system: false });
}

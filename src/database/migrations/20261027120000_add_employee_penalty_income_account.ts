import type { Knex } from 'knex';

const APP = 'app';
const KEY = 'employee_penalty_income';
const NAME = 'جزاءات الموظفين';

interface BookRow {
  branch_id: string;
}

interface ParentRow {
  id: string;
  account_type: string;
  normal_balance: string;
  statement: string;
  type_code: string;
}

/*
 * Final decision: an employee penalty is income. Adds the system
 * account «جزاءات الموظفين» under 4301 إيرادات متنوعة and maps it in
 * every auto / semi book that already exists (new books get it from the
 * template). Scratch books are left to the accountant, who maps it
 * himself.
 */
export async function up(knex: Knex): Promise<void> {
  const books = await knex<BookRow>('acc_books')
    .withSchema(APP)
    .select('branch_id')
    .whereNot('mode', 'scratch');

  for (const book of books) {
    const mapped = await knex('acc_account_mappings')
      .withSchema(APP)
      .where({ book_branch_id: book.branch_id, mapping_key: KEY })
      .first<{ id: string } | undefined>();

    if (mapped) continue;

    const parent = await knex<ParentRow>('acc_accounts')
      .withSchema(APP)
      .select('id', 'account_type', 'normal_balance', 'statement', 'type_code')
      .where('book_branch_id', book.branch_id)
      .where('code', '4301')
      .where('level', 3)
      .first();

    if (!parent) continue;

    const children = await knex<{ code: string }>('acc_accounts')
      .withSchema(APP)
      .select('code')
      .where('parent_account_id', parent.id);
    const taken = new Set(children.map((row) => row.code));

    let code = '';

    for (let value = 3; value <= 998; value += 1) {
      const candidate = `4301${String(value).padStart(3, '0')}`;

      if (!taken.has(candidate)) {
        code = candidate;
        break;
      }
    }

    if (!code) continue;

    const inserted = await knex('acc_accounts')
      .withSchema(APP)
      .insert({
        book_branch_id: book.branch_id,
        code,
        name: NAME,
        account_type: parent.account_type,
        normal_balance: parent.normal_balance,
        statement: parent.statement,
        parent_account_id: parent.id,
        level: 4,
        is_postable: true,
        is_system: true,
        system_key: KEY,
        type_code: parent.type_code,
        is_other: false,
        is_active: true,
      })
      .returning('id');
    const accountId = (inserted[0] as { id: string }).id;

    await knex('acc_account_mappings').withSchema(APP).insert({
      book_branch_id: book.branch_id,
      mapping_key: KEY,
      account_id: accountId,
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const accounts = await knex<{ id: string }>('acc_accounts')
    .withSchema(APP)
    .select('id')
    .where('system_key', KEY);
  const ids = accounts.map((row) => row.id);

  if (ids.length === 0) return;

  await knex('acc_account_mappings')
    .withSchema(APP)
    .whereIn('account_id', ids)
    .del();
  await knex('acc_accounts').withSchema(APP).whereIn('id', ids).del();
}

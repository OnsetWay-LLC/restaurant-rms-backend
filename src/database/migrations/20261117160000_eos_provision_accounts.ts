import type { Knex } from 'knex';

const APP = 'app';

interface NewAccount {
  key: string;
  name: string;
  /* the 4-digit group the account sits under */
  group: string;
}

const ACCOUNTS: NewAccount[] = [
  { key: 'eos_provision', name: 'مخصص نهاية الخدمة', group: '2103' },
  { key: 'eos_expense', name: 'مصروف نهاية الخدمة', group: '6101' },
];

interface ParentRow {
  id: string;
  account_type: string;
  normal_balance: string;
  statement: string;
  type_code: string;
}

/*
 * HR — end-of-service provision: adds the two system accounts and
 * maps them in every auto / semi book that already exists (new books get
 * them from the template; a scratch book maps them itself).
 */
export async function up(knex: Knex): Promise<void> {
  const books = await knex<{ branch_id: string }>('acc_books')
    .withSchema(APP)
    .select('branch_id')
    .whereNot('mode', 'scratch');

  for (const book of books) {
    for (const account of ACCOUNTS) {
      const mapped = await knex('acc_account_mappings')
        .withSchema(APP)
        .where({ book_branch_id: book.branch_id, mapping_key: account.key })
        .first<{ id: string } | undefined>();

      if (mapped) continue;

      const parent = await knex<ParentRow>('acc_accounts')
        .withSchema(APP)
        .select(
          'id',
          'account_type',
          'normal_balance',
          'statement',
          'type_code',
        )
        .where('book_branch_id', book.branch_id)
        .where('code', account.group)
        .where('level', 3)
        .first();

      if (!parent) continue;

      const children = await knex<{ code: string }>('acc_accounts')
        .withSchema(APP)
        .select('code')
        .where('parent_account_id', parent.id);
      const taken = new Set(children.map((row) => row.code));
      let code = '';

      for (let value = 2; value <= 998; value += 1) {
        const candidate = `${account.group}${String(value).padStart(3, '0')}`;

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
          name: account.name,
          account_type: parent.account_type,
          normal_balance: parent.normal_balance,
          statement: parent.statement,
          parent_account_id: parent.id,
          level: 4,
          is_postable: true,
          is_system: true,
          system_key: account.key,
          type_code: parent.type_code,
          is_other: false,
          is_active: true,
        })
        .returning('id');
      const accountId = (inserted[0] as { id: string }).id;

      await knex('acc_account_mappings').withSchema(APP).insert({
        book_branch_id: book.branch_id,
        mapping_key: account.key,
        account_id: accountId,
      });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  const keys = ACCOUNTS.map((account) => account.key);
  const accounts = await knex<{ id: string }>('acc_accounts')
    .withSchema(APP)
    .select('id')
    .whereIn('system_key', keys);
  const ids = accounts.map((row) => row.id);

  if (ids.length === 0) return;

  await knex('acc_account_mappings')
    .withSchema(APP)
    .whereIn('account_id', ids)
    .del();
  await knex('acc_accounts').withSchema(APP).whereIn('id', ids).del();
}

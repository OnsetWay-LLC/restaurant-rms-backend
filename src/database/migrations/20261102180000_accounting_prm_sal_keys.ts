import type { Knex } from 'knex';

import { namesForCode } from '../../modules/accounting/chart-names.i18n';

const APP = 'app';

/*
 * PRM + SAL - two new system accounts per auto / semi book (same method as
 * the loyalty backfill, idempotent):
 *   promotion_expense  6302002  under 6302 (marketing)
 *   bad_debt_expense   6304001  under the new group 6304 (63 selling expenses)
 * A scratch chart is mapped by its accountant (no account is created).
 */
interface NewGroup {
  code: string;
  name: string;
  level: 3;
  parent: string;
}

interface NewAccount {
  key: string;
  code: string;
  name: string;
  parent: string;
}

const GROUPS: NewGroup[] = [
  { code: '6304', name: 'الديون المعدومة', level: 3, parent: '63' },
];

const ACCOUNTS: NewAccount[] = [
  {
    key: 'promotion_expense',
    code: '6302002',
    name: 'تكلفة العروض الترويجية',
    parent: '6302',
  },
  {
    key: 'bad_debt_expense',
    code: '6304001',
    name: 'مصروف الديون المعدومة',
    parent: '6304',
  },
];

interface ParentRow {
  id: string;
  account_type: string;
  normal_balance: string;
  statement: string;
  type_code: string;
}

async function findAccount(
  knex: Knex,
  bookId: string,
  code: string,
): Promise<ParentRow | undefined> {
  return knex('acc_accounts')
    .withSchema(APP)
    .select<ParentRow[]>(
      'id',
      'account_type',
      'normal_balance',
      'statement',
      'type_code',
    )
    .where({ book_branch_id: bookId, code })
    .first();
}

async function insertAccount(
  knex: Knex,
  bookId: string,
  parent: ParentRow,
  input: {
    code: string;
    name: string;
    level: number;
    postable: boolean;
    key: string | null;
    typeCode: string;
    isOther: boolean;
  },
): Promise<string> {
  const inserted = await knex('acc_accounts')
    .withSchema(APP)
    .insert({
      book_branch_id: bookId,
      code: input.code,
      name: input.name,
      names: JSON.stringify(namesForCode(input.code, input.name)),
      account_type: parent.account_type,
      normal_balance: parent.normal_balance,
      statement: parent.statement,
      parent_account_id: parent.id,
      level: input.level,
      is_postable: input.postable,
      is_system: input.level < 4 || input.key !== null,
      system_key: input.key,
      type_code: input.typeCode,
      is_other: input.isOther,
      is_active: true,
    })
    .returning('id');

  return (inserted[0] as { id: string }).id;
}

export async function up(knex: Knex): Promise<void> {
  const books = await knex('acc_books')
    .withSchema(APP)
    .select<{ branch_id: string }[]>('branch_id')
    .whereNot('mode', 'scratch');

  for (const book of books) {
    for (const group of GROUPS) {
      if (await findAccount(knex, book.branch_id, group.code)) continue;

      const parent = await findAccount(knex, book.branch_id, group.parent);

      if (!parent) continue;

      await insertAccount(knex, book.branch_id, parent, {
        code: group.code,
        name: group.name,
        level: group.level,
        postable: false,
        key: null,
        typeCode: group.code,
        isOther: false,
      });
    }

    for (const account of ACCOUNTS) {
      const mapped = await knex('acc_account_mappings')
        .withSchema(APP)
        .where({ book_branch_id: book.branch_id, mapping_key: account.key })
        .first<{ id: string } | undefined>();

      if (mapped) continue;

      const parent = await findAccount(knex, book.branch_id, account.parent);

      if (!parent) continue;

      const children = await knex('acc_accounts')
        .withSchema(APP)
        .select<{ code: string }[]>('code')
        .where('parent_account_id', parent.id);
      const taken = new Set(children.map((row) => row.code));
      let code = account.code;

      if (taken.has(code)) {
        code = '';

        for (let value = 1; value <= 498; value += 1) {
          const candidate = `${account.parent}${String(value).padStart(3, '0')}`;

          if (!taken.has(candidate)) {
            code = candidate;
            break;
          }
        }
      }

      if (!code) continue;

      const accountId = await insertAccount(knex, book.branch_id, parent, {
        code,
        name: account.name,
        level: 4,
        postable: true,
        key: account.key,
        typeCode: parent.type_code,
        isOther: false,
      });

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
  const mapped = await knex('acc_account_mappings')
    .withSchema(APP)
    .select<{ account_id: string }[]>('account_id')
    .whereIn('mapping_key', keys);
  const accountIds = mapped.map((row) => row.account_id);

  /* accounts already used by an entry cannot be removed */
  const used: { account_id: string }[] =
    accountIds.length === 0
      ? []
      : await knex('acc_journal_lines')
          .withSchema(APP)
          .select<{ account_id: string }[]>('account_id')
          .whereIn('account_id', accountIds)
          .groupBy('account_id');
  const usedIds = new Set(used.map((row) => row.account_id));
  const removable = accountIds.filter((id) => !usedIds.has(id));

  if (removable.length > 0) {
    await knex('acc_account_mappings')
      .withSchema(APP)
      .whereIn('account_id', removable)
      .del();
    await knex('acc_accounts').withSchema(APP).whereIn('id', removable).del();
  }

  /* the group goes only when it is empty now */
  const groupCodes = GROUPS.map((group) => group.code);
  const groups = await knex('acc_accounts')
    .withSchema(APP)
    .select<{ id: string }[]>('id')
    .whereIn('code', groupCodes);

  for (const group of groups) {
    const child = await knex('acc_accounts')
      .withSchema(APP)
      .where('parent_account_id', group.id)
      .first<{ id: string } | undefined>('id');

    if (!child) {
      await knex('acc_accounts').withSchema(APP).where({ id: group.id }).del();
    }
  }
}

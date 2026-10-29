import type { Knex } from 'knex';

import {
  namesForCode,
  namesFromTemplate,
} from '../../modules/accounting/chart-names.i18n';

const APP = 'app';

interface AccountRow {
  id: string;
  code: string;
  name: string;
  type_code: string | null;
  level: number;
  counterpart_branch_id: string | null;
}

interface ProviderAccountRow {
  account_id: string;
  provider_name: string;
  kind: 'collections' | 'commission';
}

/*
 * The chart of accounts in every language: `names` (jsonb) beside `name`.
 *
 * `name` stays as it is (the text the book was made / edited with); the
 * screen shows names[language] and falls back to name.
 *
 * Backfill, by what the account is:
 * - default-chart accounts that still carry their default Arabic name
 *   → the nine languages (by code; levels 1–3 of a "from scratch" book,
 *   whose codes are the owner's, by their template `type_code`);
 * - branch current accounts (1108xxx) and delivery company accounts
 *   → the name templates with the branch / company name;
 * - everything else (owner-made or renamed) → {} (falls back to name).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).alterTable('acc_accounts', (table) => {
    table.jsonb('names').notNullable().defaultTo('{}');
  });

  const accounts: AccountRow[] = await knex('acc_accounts')
    .withSchema(APP)
    .select(
      'id',
      'code',
      'name',
      'type_code',
      'level',
      'counterpart_branch_id',
    );

  const branches = new Map<string, string>(
    (
      await knex('branches')
        .withSchema(APP)
        .select<{ id: string; name: string }[]>('id', 'name')
    ).map((branch) => [branch.id, branch.name]),
  );

  for (const account of accounts) {
    let names: Record<string, string> = {};

    if (account.counterpart_branch_id) {
      const branchName = branches.get(account.counterpart_branch_id);

      if (branchName) {
        names = namesFromTemplate(
          'branch_current',
          branchName.trim(),
          account.name,
        );
      }
    } else {
      names = namesForCode(account.code, account.name);

      /* a "from scratch" book: levels 1-3 keep the template code in type_code */
      if (
        Object.keys(names).length === 0 &&
        account.level <= 3 &&
        account.type_code
      ) {
        names = namesForCode(account.type_code, account.name);
      }
    }

    if (Object.keys(names).length > 0) {
      await knex('acc_accounts')
        .withSchema(APP)
        .where({ id: account.id })
        .update({ names: JSON.stringify(names) });
    }
  }

  const providerAccounts = await knex.raw<{ rows: ProviderAccountRow[] }>(
    `SELECT d.receivable_account_id AS account_id, p.name AS provider_name, 'collections' AS kind
       FROM ${APP}.acc_delivery_accounts d
       JOIN ${APP}.dlv_providers p ON p.id = d.provider_id
     UNION ALL
     SELECT d.commission_expense_account_id, p.name, 'commission'
       FROM ${APP}.acc_delivery_accounts d
       JOIN ${APP}.dlv_providers p ON p.id = d.provider_id`,
  );

  for (const row of providerAccounts.rows) {
    const prefix = row.kind === 'collections' ? 'تحصيلات' : 'عمولات';
    const template =
      row.kind === 'collections'
        ? 'delivery_collections'
        : 'delivery_commission';

    /* only the accounts that still carry the automatic name */
    await knex('acc_accounts')
      .withSchema(APP)
      .where({ id: row.account_id, name: `${prefix} ${row.provider_name}` })
      .update({
        names: JSON.stringify(namesFromTemplate(template, row.provider_name)),
      });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).alterTable('acc_accounts', (table) => {
    table.dropColumn('names');
  });
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Two new journal entry types:
 *   opening — the opening-balances entry of a book, entered by hand
 *             once (a partial unique index allows one that is not
 *             reversed);
 *   closing — the fiscal year close (results → retained earnings).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment', 'purchase', 'opening', 'closing'));
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_acc_journal_entries_one_opening
    ON ${APP_SCHEMA}.acc_journal_entries (book_branch_id)
    WHERE entry_type = 'opening' AND status <> 'reversed'
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_acc_journal_entries_one_opening`,
  );
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance', 'receipt', 'payment', 'purchase'));
  `);
}

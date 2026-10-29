import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC — cash-flow classification at the ACCOUNT, so a custom or
 * inherited chart is not classified by its code prefix alone.
 * NULL = the report falls back to its built-in rule (and warns).
 * Adds one nullable column; no data is changed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_accounts', (t) => {
    t.string('cash_flow_class', 12).nullable();
  });
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_accounts
    ADD CONSTRAINT chk_acc_accounts_cash_flow_class CHECK (
      cash_flow_class IS NULL
      OR cash_flow_class IN ('cash', 'operating', 'investing', 'financing')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.acc_accounts DROP CONSTRAINT IF EXISTS chk_acc_accounts_cash_flow_class`,
  );
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_accounts', (t) => {
    t.dropColumn('cash_flow_class');
  });
}

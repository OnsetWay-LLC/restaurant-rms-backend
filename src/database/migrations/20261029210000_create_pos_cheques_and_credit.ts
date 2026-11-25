import type { Knex } from 'knex';

const APP = 'app';
const KEY = 'cheques_under_collection';
const NAME = 'شيكات تحت التحصيل';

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
 * POS-1c (part 2) — cheques and credit sales.
 *
 * - pos_cheques: a cheque taken as payment. The cashier only receives it;
 *   the accountant moves it through its own lifecycle (team lead decision):
 *   received -> pending_deposit -> deposited -> cleared | bounced ->
 *   replaced | written_off. Rows are never deleted; every move is an event.
 * - pos_credit_limits: the credit limit of a customer for the «on account»
 *   method, until the sales module (SAL) owns it.
 * - the system account «شيكات تحت التحصيل» (1103xxx) in every existing
 *   auto / semi book; new books get it from the chart template.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.pos_cheques (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id uuid NOT NULL UNIQUE REFERENCES ${APP}.pos_payments(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      cheque_no varchar(40) NOT NULL,
      bank_name varchar(100) NOT NULL,
      drawer_name varchar(150) NULL,
      due_date date NOT NULL,
      amount numeric(18,4) NOT NULL,
      currency_code char(3) NOT NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'received',
      replaced_by_cheque_no varchar(40) NULL,
      received_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      received_at timestamptz NOT NULL DEFAULT now(),
      status_changed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      status_changed_at timestamptz NULL,
      CONSTRAINT ck_pos_cheques_status CHECK (
        status IN ('received','pending_deposit','deposited','cleared','bounced','replaced','written_off')
      ),
      CONSTRAINT ck_pos_cheques_amount CHECK (amount > 0)
    );
    CREATE INDEX ix_pos_cheques_branch_status ON ${APP}.pos_cheques (branch_id, status, due_date);
    CREATE UNIQUE INDEX ux_pos_cheques_number
      ON ${APP}.pos_cheques (branch_id, bank_name, cheque_no) WHERE status <> 'replaced';

    CREATE TABLE ${APP}.pos_cheque_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cheque_id uuid NOT NULL REFERENCES ${APP}.pos_cheques(id) ON DELETE RESTRICT,
      from_status varchar(20) NULL,
      to_status varchar(20) NOT NULL,
      actor_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      note text NULL,
      journal_entry_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_pos_cheque_events_cheque ON ${APP}.pos_cheque_events (cheque_id, created_at);

    CREATE TABLE ${APP}.pos_credit_limits (
      customer_id uuid PRIMARY KEY REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      credit_limit numeric(18,4) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      updated_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_credit_limits_limit CHECK (credit_limit >= 0)
    );
  `);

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
      .where('code', '1103')
      .where('level', 3)
      .first();

    if (!parent) continue;

    const children = await knex<{ code: string }>('acc_accounts')
      .withSchema(APP)
      .select('code')
      .where('parent_account_id', parent.id);
    const taken = new Set(children.map((row) => row.code));
    let code = '';

    for (let value = 4; value <= 998; value += 1) {
      const candidate = `1103${String(value).padStart(3, '0')}`;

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

  if (ids.length > 0) {
    await knex('acc_account_mappings')
      .withSchema(APP)
      .whereIn('account_id', ids)
      .del();
    await knex('acc_accounts').withSchema(APP).whereIn('id', ids).del();
  }

  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_credit_limits;
    DROP TABLE IF EXISTS ${APP}.pos_cheque_events;
    DROP TABLE IF EXISTS ${APP}.pos_cheques;
  `);
}

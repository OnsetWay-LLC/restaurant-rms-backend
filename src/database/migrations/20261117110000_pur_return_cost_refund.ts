import type { Knex } from 'knex';

const S = 'app';

/*
 * Purchase returns at cost, in ONE entry (cost + input VAT against the
 * supplier), a way to reverse a posted return, and refunds received in
 * cash against the return (receipt voucher linked to the return).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.pur_return_lines
      ADD COLUMN IF NOT EXISTS posted_tax numeric(18,4) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS cost_amount numeric(18,4) NULL;

    ALTER TABLE ${S}.pur_returns
      ADD COLUMN IF NOT EXISTS cost_amount numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS posted_tax numeric(18,4) NULL,
      ADD COLUMN IF NOT EXISTS journal_entry_id uuid NULL,
      ADD COLUMN IF NOT EXISTS reversed_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS reversed_by uuid NULL,
      ADD COLUMN IF NOT EXISTS reverse_reason varchar(500) NULL;

    ALTER TABLE ${S}.pur_returns DROP CONSTRAINT IF EXISTS chk_pur_returns_status;
    ALTER TABLE ${S}.pur_returns ADD CONSTRAINT chk_pur_returns_status CHECK (
      status IN ('draft', 'pending_approval', 'approved', 'posted', 'cancelled', 'reversed')
    );

    ALTER TABLE ${S}.acc_cash_vouchers
      ADD COLUMN IF NOT EXISTS source_return_id uuid NULL,
      ADD COLUMN IF NOT EXISTS debit_note_id uuid NULL;
    CREATE INDEX IF NOT EXISTS ix_acc_cash_vouchers_return
      ON ${S}.acc_cash_vouchers (source_return_id) WHERE source_return_id IS NOT NULL;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${S}.ix_acc_cash_vouchers_return;
    ALTER TABLE ${S}.acc_cash_vouchers
      DROP COLUMN IF EXISTS debit_note_id,
      DROP COLUMN IF EXISTS source_return_id;
    ALTER TABLE ${S}.pur_returns
      DROP COLUMN IF EXISTS reverse_reason,
      DROP COLUMN IF EXISTS reversed_by,
      DROP COLUMN IF EXISTS reversed_at,
      DROP COLUMN IF EXISTS journal_entry_id,
      DROP COLUMN IF EXISTS posted_tax,
      DROP COLUMN IF EXISTS cost_amount;
    ALTER TABLE ${S}.pur_return_lines
      DROP COLUMN IF EXISTS cost_amount,
      DROP COLUMN IF EXISTS posted_tax;
  `);
}

import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC — a posted stock count can be reversed: its adjustments are
 * reversed with their journal entries.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_counts
    ADD COLUMN IF NOT EXISTS reversed_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS reversed_by uuid NULL,
    ADD COLUMN IF NOT EXISTS reverse_reason varchar(500) NULL,
    DROP CONSTRAINT chk_inv_stock_counts_status,
    ADD CONSTRAINT chk_inv_stock_counts_status CHECK (
      status IN ('open', 'pending_approval', 'posted', 'cancelled', 'reversed')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP_SCHEMA}.inv_stock_counts
    SET status = 'posted' WHERE status = 'reversed'
  `);
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_stock_counts
    DROP CONSTRAINT chk_inv_stock_counts_status,
    ADD CONSTRAINT chk_inv_stock_counts_status CHECK (
      status IN ('open', 'pending_approval', 'posted', 'cancelled')
    ),
    DROP COLUMN IF EXISTS reversed_at,
    DROP COLUMN IF EXISTS reversed_by,
    DROP COLUMN IF EXISTS reverse_reason
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * P2 (2026-11-11): fixes from the live E2E run.
 *
 *  sal_documents.tax_channel      the channel the totals of a quote / order /
 *                                 delivery note were computed with, so the
 *                                 invoice made from it keeps the same service
 *                                 charge and tax (12.00 vs 13.20 bug).
 *                                 NULL on documents created before this.
 *  pur_settings.allow_future_receipt_date
 *                                 false (default): a goods receipt dated after
 *                                 today is rejected (RECEIPT_DATE_IN_FUTURE).
 *  pur_returns                    status `reversed` + who / when / why, for the
 *                                 new POST /purchasing/returns/:id/actions/reverse.
 *
 * No sequences, so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.sal_documents
      ADD COLUMN IF NOT EXISTS tax_channel varchar(20) NULL;

    ALTER TABLE ${APP}.pur_settings
      ADD COLUMN IF NOT EXISTS allow_future_receipt_date boolean NOT NULL DEFAULT false;

    ALTER TABLE ${APP}.pur_returns
      ADD COLUMN IF NOT EXISTS reversed_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS reversed_by uuid NULL,
      ADD COLUMN IF NOT EXISTS reverse_reason varchar(500) NULL;
    ALTER TABLE ${APP}.pur_returns
      DROP CONSTRAINT IF EXISTS chk_pur_returns_status;
    ALTER TABLE ${APP}.pur_returns
      ADD CONSTRAINT chk_pur_returns_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'posted', 'cancelled', 'reversed')
      );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP}.pur_returns SET status = 'cancelled' WHERE status = 'reversed';
    ALTER TABLE ${APP}.pur_returns
      DROP CONSTRAINT IF EXISTS chk_pur_returns_status;
    ALTER TABLE ${APP}.pur_returns
      ADD CONSTRAINT chk_pur_returns_status CHECK (
        status IN ('draft', 'pending_approval', 'approved', 'posted', 'cancelled')
      );
    ALTER TABLE ${APP}.pur_returns
      DROP COLUMN IF EXISTS reversed_at,
      DROP COLUMN IF EXISTS reversed_by,
      DROP COLUMN IF EXISTS reverse_reason;
    ALTER TABLE ${APP}.pur_settings
      DROP COLUMN IF EXISTS allow_future_receipt_date;
    ALTER TABLE ${APP}.sal_documents
      DROP COLUMN IF EXISTS tax_channel;
  `);
}

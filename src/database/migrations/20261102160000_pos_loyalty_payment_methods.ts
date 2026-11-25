import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS x LOY / PRM integration.
 *
 * - pos_payments.method and pos_refunds.method also accept 'loyalty_points'
 *   and 'gift_card' (their journal lines debit / credit the liability keys
 *   returned by LoyaltyService).
 * - pos_payments.settlement: what LOY returned for the tender (parts per
 *   branch, settlement key, points / card used) - the sale entry reads it.
 * - pos_payments.restored_amount: how much of the payment was already given
 *   back to the points / card by refunds (so partial refunds never restore
 *   more than was paid).
 *
 * pos_order_discounts already allows source 'promotion' (kind 'amount'), so
 * the promotion rows need no constraint change.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_payments DROP CONSTRAINT ck_pos_payments_method;
    ALTER TABLE ${APP}.pos_payments ADD CONSTRAINT ck_pos_payments_method CHECK (
      method IN ('cash','card','wallet','voucher','credit','on_account','bank_transfer','cheque','loyalty_points','gift_card')
    );

    ALTER TABLE ${APP}.pos_refunds DROP CONSTRAINT ck_pos_refunds_method;
    ALTER TABLE ${APP}.pos_refunds ADD CONSTRAINT ck_pos_refunds_method CHECK (
      method IN ('cash','card','wallet','bank_transfer','on_account','credit','loyalty_points','gift_card')
    );

    ALTER TABLE ${APP}.pos_payments
      ADD COLUMN settlement jsonb,
      ADD COLUMN restored_amount numeric(18,4) NOT NULL DEFAULT 0;
  `);
}

/* down fails (check violation) while loyalty_points / gift_card rows exist: nothing is deleted */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_payments
      DROP COLUMN IF EXISTS restored_amount,
      DROP COLUMN IF EXISTS settlement;

    ALTER TABLE ${APP}.pos_refunds DROP CONSTRAINT IF EXISTS ck_pos_refunds_method;
    ALTER TABLE ${APP}.pos_refunds ADD CONSTRAINT ck_pos_refunds_method CHECK (
      method IN ('cash','card','wallet','bank_transfer','on_account','credit')
    );

    ALTER TABLE ${APP}.pos_payments DROP CONSTRAINT IF EXISTS ck_pos_payments_method;
    ALTER TABLE ${APP}.pos_payments ADD CONSTRAINT ck_pos_payments_method CHECK (
      method IN ('cash','card','wallet','voucher','credit','on_account','bank_transfer','cheque')
    );
  `);
}

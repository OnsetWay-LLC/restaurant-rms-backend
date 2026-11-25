import type { Knex } from 'knex';

const APP = 'app';

/*
 * P1 (wave 7): loy_redeem_attempts.method was varchar(10) but the value
 * 'phone_last4' has 11 characters -> a wrong phone check on a points payment
 * crashed with 500 instead of 422 LOY_IDENTITY_FAILED (and the wrong attempt
 * was never counted).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${APP}.loy_redeem_attempts ALTER COLUMN method TYPE varchar(20)`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `DELETE FROM ${APP}.loy_redeem_attempts WHERE char_length(method) > 10`,
  );
  await knex.raw(
    `ALTER TABLE ${APP}.loy_redeem_attempts ALTER COLUMN method TYPE varchar(10)`,
  );
}

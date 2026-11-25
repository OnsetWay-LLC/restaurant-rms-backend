import type { Knex } from 'knex';

/*
 * The idempotency scope of "pay one invoice" is
 * "pur_pay_invoice:<uuid>" (51 chars) — wider than the first varchar(40).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.pur_idempotency_keys ALTER COLUMN scope TYPE varchar(100)`,
  );
}

export async function down(): Promise<void> {
  /* widening is harmless; nothing to undo */
}

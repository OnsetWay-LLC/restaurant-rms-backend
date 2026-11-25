import type { Knex } from 'knex';

const S = 'app';

/*
 * P3 (2026-11-11) - fixes from the live E2E run:
 *  - sys_idempotency_keys: fingerprint of the request behind every
 *    Idempotency-Key (same key + different request -> 409, all modules).
 *  - hr_contracts.salary_applied_at: a renewal that starts in the future
 *    changes the employee's base salary on its start date, not at renewal.
 *    Every existing contract counts as applied.
 *  - att_monthly_sheets.zero_work_reason: why a sheet with scheduled days and
 *    no worked day was approved.
 * No sequences (composite / uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${S}.sys_idempotency_keys (
      user_key varchar(64) NOT NULL DEFAULT '',
      idem_key varchar(100) NOT NULL,
      route varchar(200) NOT NULL,
      fingerprint char(64) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_key, idem_key, route)
    )
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_sys_idempotency_keys_created
      ON ${S}.sys_idempotency_keys (created_at)
  `);

  await knex.raw(`
    ALTER TABLE ${S}.hr_contracts
      ADD COLUMN IF NOT EXISTS salary_applied_at timestamptz NULL
  `);
  await knex.raw(`
    UPDATE ${S}.hr_contracts
       SET salary_applied_at = COALESCE(updated_at, created_at, now())
     WHERE salary_applied_at IS NULL
       AND NOT (status = 'active' AND start_date > current_date)
  `);

  await knex.raw(`
    ALTER TABLE ${S}.att_monthly_sheets
      ADD COLUMN IF NOT EXISTS zero_work_reason varchar(500) NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${S}.att_monthly_sheets DROP COLUMN IF EXISTS zero_work_reason`,
  );
  await knex.raw(
    `ALTER TABLE ${S}.hr_contracts DROP COLUMN IF EXISTS salary_applied_at`,
  );
  await knex.raw(`DROP TABLE IF EXISTS ${S}.sys_idempotency_keys`);
}

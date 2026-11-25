import type { Knex } from 'knex';

const APP = 'app';

/*
 * HR — monthly end-of-service provision, one row per employee per month.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.hr_eos_provisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid NOT NULL REFERENCES ${APP}.hr_employees (id),
      period char(7) NOT NULL,
      required_amount numeric(18,4) NOT NULL,
      booked_before numeric(18,4) NOT NULL,
      posted_amount numeric(18,4) NOT NULL,
      journal_entry_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT uq_hr_eos_provisions UNIQUE (employee_id, period)
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_hr_eos_provisions_period
    ON ${APP}.hr_eos_provisions (period)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS ${APP}.hr_eos_provisions`);
}

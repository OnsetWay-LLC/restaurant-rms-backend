import type { Knex } from 'knex';

/* D19: opening hours (per weekday) and the public address of a branch for the customer app. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.drc_branch_settings
      ADD COLUMN IF NOT EXISTS address varchar(300) NULL;

    CREATE TABLE IF NOT EXISTS app.drc_branch_hours (
      branch_id uuid NOT NULL REFERENCES app.branches(id) ON DELETE CASCADE,
      weekday smallint NOT NULL,
      is_closed boolean NOT NULL DEFAULT false,
      opens_at time NULL,
      closes_at time NULL,
      PRIMARY KEY (branch_id, weekday),
      CONSTRAINT ck_drc_branch_hours_weekday CHECK (weekday BETWEEN 0 AND 6),
      CONSTRAINT ck_drc_branch_hours_times CHECK (
        is_closed OR (opens_at IS NOT NULL AND closes_at IS NOT NULL)
      )
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS app.drc_branch_hours;
    ALTER TABLE app.drc_branch_settings DROP COLUMN IF EXISTS address;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * C17/C18: the reservation list by a range of days is one query (index on
 * branch + start for every status), and the staff can change the status
 * (arrived / late / no-show / left). Every change is logged.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.drc_reservations
      ADD COLUMN IF NOT EXISTS late_minutes smallint NULL,
      ADD COLUMN IF NOT EXISTS status_changed_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS status_changed_by uuid NULL;
    ALTER TABLE ${APP}.drc_reservations
      DROP CONSTRAINT IF EXISTS ck_drc_rsv_late;
    ALTER TABLE ${APP}.drc_reservations
      ADD CONSTRAINT ck_drc_rsv_late CHECK (
        late_minutes IS NULL OR (late_minutes BETWEEN 5 AND 120)
      );
    CREATE INDEX IF NOT EXISTS ix_drc_reservations_branch_start
      ON ${APP}.drc_reservations (branch_id, starts_at);

    CREATE TABLE IF NOT EXISTS ${APP}.drc_reservation_status_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      reservation_id uuid NOT NULL REFERENCES ${APP}.drc_reservations(id) ON DELETE CASCADE,
      from_status varchar(10) NOT NULL,
      to_status varchar(10) NOT NULL,
      from_late_minutes smallint NULL,
      to_late_minutes smallint NULL,
      changed_by uuid NULL,
      changed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_drc_rsv_status_log
      ON ${APP}.drc_reservation_status_log (reservation_id, changed_at);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.drc_reservation_status_log;
    DROP INDEX IF EXISTS ${APP}.ix_drc_reservations_branch_start;
    ALTER TABLE ${APP}.drc_reservations DROP CONSTRAINT IF EXISTS ck_drc_rsv_late;
    ALTER TABLE ${APP}.drc_reservations
      DROP COLUMN IF EXISTS late_minutes,
      DROP COLUMN IF EXISTS status_changed_at,
      DROP COLUMN IF EXISTS status_changed_by;
  `);
}

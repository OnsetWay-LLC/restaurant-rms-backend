import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * 2026-11-15 - the CFO may hold other roles (owner, mother / branch
 * accountant ...), but only ONE user can be the CFO. The X2 trigger "CFO is
 * the only role" is replaced by a backstop "one CFO holder".
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_sec_cfo_only_role
      ON ${APP_SCHEMA}.sec_user_scope_assignments;
    DROP FUNCTION IF EXISTS ${APP_SCHEMA}.sec_cfo_only_role_guard();

    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.sec_cfo_single_holder_guard()
    RETURNS trigger LANGUAGE plpgsql AS $fn$
    DECLARE
      v_cfo uuid;
    BEGIN
      IF NEW.effective_to IS NOT NULL THEN
        RETURN NEW;
      END IF;

      SELECT id INTO v_cfo FROM ${APP_SCHEMA}.sec_roles WHERE code = 'CFO';

      IF v_cfo IS NULL OR NEW.role_id <> v_cfo THEN
        RETURN NEW;
      END IF;

      IF EXISTS (
        SELECT 1 FROM ${APP_SCHEMA}.sec_user_scope_assignments a
         WHERE a.role_id = v_cfo AND a.effective_to IS NULL
           AND a.user_id <> NEW.user_id
      ) THEN
        RAISE EXCEPTION 'CFO_ALREADY_ASSIGNED' USING ERRCODE = '23514';
      END IF;

      RETURN NEW;
    END
    $fn$;

    DROP TRIGGER IF EXISTS trg_sec_cfo_single_holder
      ON ${APP_SCHEMA}.sec_user_scope_assignments;
    CREATE TRIGGER trg_sec_cfo_single_holder
      BEFORE INSERT ON ${APP_SCHEMA}.sec_user_scope_assignments
      FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.sec_cfo_single_holder_guard();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_sec_cfo_single_holder
      ON ${APP_SCHEMA}.sec_user_scope_assignments;
    DROP FUNCTION IF EXISTS ${APP_SCHEMA}.sec_cfo_single_holder_guard();
  `);
}

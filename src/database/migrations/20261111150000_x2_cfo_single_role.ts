import type { Knex } from 'knex';

import { mergeFinanceManagerRoles } from '../../modules/security-access/cfo-role.maintenance';

const APP_SCHEMA = 'app';

/*
 * X2 (2026-11-11) - CFO role rules.
 *  - exactly ONE finance-manager role (CFO): leftover FINANCE_MANAGER /
 *    "Finance Manager" / "المدير المالي" roles are merged into CFO
 *    (users moved, role deleted, audit kept in sys_audit_events);
 *  - backstop trigger: a CFO assignment and any other role assignment can
 *    never be active for the same user (the service raises the friendly
 *    422 CFO_MUST_BE_ONLY_ROLE first).
 * Idempotent: re-running changes nothing.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    await mergeFinanceManagerRoles(trx);

    await trx.raw(`
      CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.sec_cfo_only_role_guard()
      RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE
        v_cfo uuid;
      BEGIN
        IF NEW.effective_to IS NOT NULL THEN
          RETURN NEW;
        END IF;

        SELECT id INTO v_cfo FROM ${APP_SCHEMA}.sec_roles WHERE code = 'CFO';

        IF v_cfo IS NULL THEN
          RETURN NEW;
        END IF;

        IF NEW.role_id = v_cfo THEN
          IF EXISTS (
            SELECT 1 FROM ${APP_SCHEMA}.sec_user_scope_assignments a
             WHERE a.user_id = NEW.user_id AND a.effective_to IS NULL
               AND a.role_id <> v_cfo
          ) THEN
            RAISE EXCEPTION 'CFO_MUST_BE_ONLY_ROLE' USING ERRCODE = '23514';
          END IF;
        ELSIF EXISTS (
          SELECT 1 FROM ${APP_SCHEMA}.sec_user_scope_assignments a
           WHERE a.user_id = NEW.user_id AND a.effective_to IS NULL
             AND a.role_id = v_cfo
        ) THEN
          RAISE EXCEPTION 'CFO_MUST_BE_ONLY_ROLE' USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
      END
      $fn$;

      DROP TRIGGER IF EXISTS trg_sec_cfo_only_role
        ON ${APP_SCHEMA}.sec_user_scope_assignments;
      CREATE TRIGGER trg_sec_cfo_only_role
        BEFORE INSERT ON ${APP_SCHEMA}.sec_user_scope_assignments
        FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.sec_cfo_only_role_guard();
    `);
  });
}

/*
 * The merge is data-only and is not undone (the removed duplicate role is
 * gone for good); only the guard is dropped.
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_sec_cfo_only_role
      ON ${APP_SCHEMA}.sec_user_scope_assignments;
    DROP FUNCTION IF EXISTS ${APP_SCHEMA}.sec_cfo_only_role_guard();
  `);
}

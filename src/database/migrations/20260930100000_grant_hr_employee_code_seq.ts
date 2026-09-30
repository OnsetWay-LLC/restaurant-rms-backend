import type { Knex } from 'knex';

/*
 * FR-HRM-001 — fix: the app's runtime DB role got
 * "permission denied for sequence hr_employee_code_seq" (42501).
 *
 * The migration role owns the new sequence, but only tables inherit
 * the app role's privileges. Grant USAGE on the sequence to every
 * role that can already INSERT into app.hr_employees, so no role
 * name is hard-coded here.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT grantee
        FROM information_schema.table_privileges
        WHERE table_schema = 'app'
          AND table_name = 'hr_employees'
          AND privilege_type = 'INSERT'
          AND grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE app.hr_employee_code_seq TO PUBLIC';
        ELSE
          EXECUTE format(
            'GRANT USAGE, SELECT ON SEQUENCE app.hr_employee_code_seq TO %I',
            r.grantee
          );
        END IF;
      END LOOP;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT grantee
        FROM information_schema.usage_privileges
        WHERE object_schema = 'app'
          AND object_name = 'hr_employee_code_seq'
          AND object_type = 'SEQUENCE'
          AND grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE 'REVOKE USAGE, SELECT ON SEQUENCE app.hr_employee_code_seq FROM PUBLIC';
        ELSE
          EXECUTE format(
            'REVOKE USAGE, SELECT ON SEQUENCE app.hr_employee_code_seq FROM %I',
            r.grantee
          );
        END IF;
      END LOOP;
    END
    $$;
  `);
}

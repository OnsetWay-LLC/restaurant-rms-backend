import type { Knex } from 'knex';

/*
 * ADV — the app's runtime DB role needs USAGE on the new advance
 * number sequence (same fix as hr_employee_code_seq): granted to
 * every role that can INSERT into app.adv_advance_requests.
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
          AND table_name = 'adv_advance_requests'
          AND privilege_type = 'INSERT'
          AND grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE app.adv_request_number_seq TO PUBLIC';
        ELSE
          EXECUTE format(
            'GRANT USAGE, SELECT ON SEQUENCE app.adv_request_number_seq TO %I',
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
          AND object_name = 'adv_request_number_seq'
          AND object_type = 'SEQUENCE'
          AND grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE 'REVOKE USAGE, SELECT ON SEQUENCE app.adv_request_number_seq FROM PUBLIC';
        ELSE
          EXECUTE format(
            'REVOKE USAGE, SELECT ON SEQUENCE app.adv_request_number_seq FROM %I',
            r.grantee
          );
        END IF;
      END LOOP;
    END
    $$;
  `);
}

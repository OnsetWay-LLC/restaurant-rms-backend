import type { Knex } from 'knex';

/*
 * The app's runtime DB role needs USAGE on every sequence created by the
 * LOY / PRM / SAL / MKT / QR / POS-gap / EIN migrations (same fix as
 * hr_employee_code_seq and adv_request_number_seq): each sequence is granted
 * to every role that can INSERT into the table that owns it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT
               sn.nspname AS seq_schema,
               s.relname  AS seq_name,
               tp.grantee AS grantee
          FROM pg_class s
          JOIN pg_namespace sn ON sn.oid = s.relnamespace
          JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
          JOIN pg_class t ON t.oid = d.refobjid
          JOIN pg_namespace tn ON tn.oid = t.relnamespace
          JOIN information_schema.table_privileges tp
            ON tp.table_schema = tn.nspname
           AND tp.table_name = t.relname
           AND tp.privilege_type = 'INSERT'
         WHERE s.relkind = 'S'
           AND sn.nspname = 'app'
           AND tp.grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO PUBLIC', r.seq_schema, r.seq_name);
        ELSE
          EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', r.seq_schema, r.seq_name, r.grantee);
        END IF;
      END LOOP;
    END
    $$;
  `);
}

export async function down(): Promise<void> {
  /* grants are idempotent and harmless; nothing to undo */
}

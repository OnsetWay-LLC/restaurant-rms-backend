import type { Knex } from 'knex';

const APP = 'app';

/*
 * Z1_GLUE (wave 4): wires what earlier waves left unwired.
 *
 * 1. glue_settings (single row): the switches of every behaviour change made
 *    by this wave (central numbering, posting rules, cost-centre tagging,
 *    cost-centre sync, rating sink, DRC unpaid auto-cancel).
 * 2. Central document numbering: the types that now take their number from
 *    DocumentNumberingService are flagged wired = true.
 * 3. Cost centres: org_cost_centers (N6) is the master and acc_cost_centers
 *    (N7) is a mirror with THE SAME id, kept in step by triggers in both
 *    directions; app.glue_resync_cost_centers() backfills / repairs (run here).
 *    glue_branch_cost_centers = the default centre of a branch (used for
 *    revenue / expense lines that have no account default).
 * 4. DRC reservations hold a table: table_binding / buffer / no-show grace on
 *    the branch reservation settings and audit columns on the reservation.
 *
 * No sequences (uuid / composite keys), so no sequence grants are needed.
 * Grants of the new tables follow the roles that may write acc_cost_centers.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.glue_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      numbering_central boolean NOT NULL DEFAULT true,
      posting_rules_enabled boolean NOT NULL DEFAULT false,
      auto_cost_center_tagging boolean NOT NULL DEFAULT true,
      branch_cost_center_fallback boolean NOT NULL DEFAULT false,
      cost_center_sync boolean NOT NULL DEFAULT true,
      rating_sink_enabled boolean NOT NULL DEFAULT true,
      drc_unpaid_auto_cancel boolean NOT NULL DEFAULT true,
      drc_unpaid_timeout_minutes integer NOT NULL DEFAULT 30,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_glue_settings_single CHECK (id = 1),
      CONSTRAINT ck_glue_settings_timeout CHECK (drc_unpaid_timeout_minutes BETWEEN 5 AND 1440)
    );
    INSERT INTO ${APP}.glue_settings (id) VALUES (1);

    CREATE TABLE ${APP}.glue_branch_cost_centers (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      cost_center_id uuid NOT NULL REFERENCES ${APP}.acc_cost_centers(id) ON DELETE RESTRICT,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    UPDATE ${APP}.doc_numbering_settings
       SET wired = true
     WHERE doc_type IN (
       'inv_in', 'inv_out', 'inv_transfer', 'inv_count',
       'sal_quote', 'sal_order', 'sal_contract', 'sal_invoice', 'sal_receipt',
       'sal_credit_note', 'sal_delivery_note', 'sal_payment',
       'pur_request', 'pur_order', 'pur_receipt', 'pur_invoice'
     );

    ALTER TABLE ${APP}.drc_reservation_settings
      ADD COLUMN table_binding boolean NOT NULL DEFAULT true,
      ADD COLUMN table_buffer_minutes integer NOT NULL DEFAULT 0,
      ADD COLUMN no_show_grace_minutes integer NOT NULL DEFAULT 20,
      ADD CONSTRAINT ck_drc_rsv_buffer CHECK (table_buffer_minutes BETWEEN 0 AND 120),
      ADD CONSTRAINT ck_drc_rsv_grace CHECK (no_show_grace_minutes BETWEEN 0 AND 240);

    ALTER TABLE ${APP}.drc_reservations
      ADD COLUMN table_source varchar(8) NULL,
      ADD COLUMN table_assigned_at timestamptz NULL,
      ADD COLUMN table_assigned_by uuid NULL,
      ADD COLUMN seated_at timestamptz NULL,
      ADD COLUMN closed_at timestamptz NULL,
      ADD CONSTRAINT ck_drc_rsv_table_source CHECK (table_source IS NULL OR table_source IN ('auto', 'staff'));
    CREATE INDEX ix_drc_reservations_table ON ${APP}.drc_reservations (table_id, starts_at)
      WHERE table_id IS NOT NULL AND status IN ('booked', 'seated');
  `);

  /* ---------------------- cost centre bridge (N6 <-> N7) ---------------------- */

  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP}.glue_org_cc_to_acc() RETURNS trigger AS $$
    DECLARE
      v_on boolean;
      v_code text;
      v_bcode text;
      v_changed boolean;
    BEGIN
      IF pg_trigger_depth() > 1 OR current_setting('glue.skip_cc_sync', true) = 'on' THEN
        RETURN NEW;
      END IF;
      SELECT cost_center_sync INTO v_on FROM ${APP}.glue_settings WHERE id = 1;
      IF NOT COALESCE(v_on, true) THEN
        RETURN NEW;
      END IF;
      v_changed := TG_OP = 'INSERT' OR NEW.code IS DISTINCT FROM OLD.code;
      v_code := NEW.code;
      IF EXISTS (SELECT 1 FROM ${APP}.acc_cost_centers a WHERE lower(a.code) = lower(NEW.code) AND a.id <> NEW.id) THEN
        SELECT code INTO v_bcode FROM ${APP}.branches WHERE id = NEW.branch_id;
        v_code := left(NEW.code, 30) || '@' || left(COALESCE(v_bcode, 'BR'), 9);
      END IF;
      INSERT INTO ${APP}.acc_cost_centers
        (id, branch_id, parent_id, code, name_ar, name_en, level_no, status, created_at, created_by, updated_at)
      VALUES
        (NEW.id, NEW.branch_id,
         (SELECT p.id FROM ${APP}.acc_cost_centers p WHERE p.id = NEW.parent_cost_center_id),
         v_code, NEW.name_ar, NEW.name_en, NEW.level, NEW.status, NEW.created_at, NEW.created_by, NEW.updated_at)
      ON CONFLICT (id) DO UPDATE SET
        branch_id = EXCLUDED.branch_id,
        parent_id = EXCLUDED.parent_id,
        code = CASE WHEN v_changed THEN EXCLUDED.code ELSE ${APP}.acc_cost_centers.code END,
        name_ar = EXCLUDED.name_ar,
        name_en = EXCLUDED.name_en,
        level_no = EXCLUDED.level_no,
        status = EXCLUDED.status,
        updated_at = now();
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ${APP}.glue_acc_cc_to_org() RETURNS trigger AS $$
    DECLARE
      v_on boolean;
      v_branch uuid;
      v_code text;
      v_changed boolean;
    BEGIN
      IF pg_trigger_depth() > 1 OR current_setting('glue.skip_cc_sync', true) = 'on' THEN
        RETURN NEW;
      END IF;
      SELECT cost_center_sync INTO v_on FROM ${APP}.glue_settings WHERE id = 1;
      IF NOT COALESCE(v_on, true) THEN
        RETURN NEW;
      END IF;
      v_branch := COALESCE(
        NEW.branch_id,
        (SELECT id FROM ${APP}.branches WHERE is_head_office = true LIMIT 1),
        (SELECT id FROM ${APP}.branches ORDER BY created_at LIMIT 1));
      IF v_branch IS NULL THEN
        RETURN NEW;
      END IF;
      v_changed := TG_OP = 'INSERT' OR NEW.code IS DISTINCT FROM OLD.code;
      v_code := left(NEW.code, 30);
      IF EXISTS (SELECT 1 FROM ${APP}.org_cost_centers o WHERE o.branch_id = v_branch AND o.code = v_code AND o.id <> NEW.id) THEN
        v_code := left(NEW.code, 23) || '~' || substr(md5(NEW.id::text), 1, 6);
      END IF;
      INSERT INTO ${APP}.org_cost_centers
        (id, branch_id, parent_cost_center_id, code, name_ar, name_en, level, status, created_by, created_at, updated_at)
      VALUES
        (NEW.id, v_branch,
         (SELECT p.id FROM ${APP}.org_cost_centers p WHERE p.id = NEW.parent_id),
         v_code, NEW.name_ar, NEW.name_en, LEAST(GREATEST(NEW.level_no, 1), 8), NEW.status,
         (SELECT u.id FROM ${APP}.sec_users u WHERE u.id = NEW.created_by),
         NEW.created_at, NEW.updated_at)
      ON CONFLICT (id) DO UPDATE SET
        parent_cost_center_id = EXCLUDED.parent_cost_center_id,
        code = CASE WHEN v_changed THEN EXCLUDED.code ELSE ${APP}.org_cost_centers.code END,
        name_ar = EXCLUDED.name_ar,
        name_en = EXCLUDED.name_en,
        level = EXCLUDED.level,
        status = EXCLUDED.status,
        updated_at = now();
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ${APP}.glue_org_cc_deleted() RETURNS trigger AS $$
    BEGIN
      IF pg_trigger_depth() > 1 OR current_setting('glue.skip_cc_sync', true) = 'on' THEN
        RETURN OLD;
      END IF;
      /* a mirror that journal tags / defaults / assets point to cannot go: the FK error makes N6 answer COST_CENTER_IN_USE */
      DELETE FROM ${APP}.acc_cost_centers WHERE id = OLD.id;
      RETURN OLD;
    END
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_glue_org_cc_sync
      AFTER INSERT OR UPDATE ON ${APP}.org_cost_centers
      FOR EACH ROW EXECUTE FUNCTION ${APP}.glue_org_cc_to_acc();
    CREATE TRIGGER trg_glue_org_cc_deleted
      BEFORE DELETE ON ${APP}.org_cost_centers
      FOR EACH ROW EXECUTE FUNCTION ${APP}.glue_org_cc_deleted();
    CREATE TRIGGER trg_glue_acc_cc_sync
      AFTER INSERT OR UPDATE ON ${APP}.acc_cost_centers
      FOR EACH ROW EXECUTE FUNCTION ${APP}.glue_acc_cc_to_org();
  `);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP}.glue_resync_cost_centers() RETURNS integer AS $$
    DECLARE
      n integer := 0;
      k integer := 0;
      p record;
      fk record;
      v_head uuid;
      v_default uuid;
      v_tmp text;
    BEGIN
      PERFORM set_config('glue.skip_cc_sync', 'on', true);
      SELECT id INTO v_head FROM ${APP}.branches WHERE is_head_office = true LIMIT 1;
      v_default := COALESCE(v_head, (SELECT id FROM ${APP}.branches ORDER BY created_at LIMIT 1));

      /* 1. the same centre created on both sides with different ids: keep the N6 id */
      FOR p IN
        SELECT a.id AS acc_id, o.id AS org_id, a.code AS acc_code
          FROM ${APP}.acc_cost_centers a
          JOIN ${APP}.org_cost_centers o
            ON lower(o.code) = lower(a.code)
           AND o.branch_id = COALESCE(a.branch_id, v_head)
         WHERE a.id <> o.id
           AND NOT EXISTS (SELECT 1 FROM ${APP}.acc_cost_centers x WHERE x.id = o.id)
      LOOP
        v_tmp := left(p.acc_code, 30) || '~' || substr(md5(p.org_id::text), 1, 6);
        INSERT INTO ${APP}.acc_cost_centers
          (id, branch_id, parent_id, code, name_ar, name_en, level_no, status, created_at, created_by, updated_at, updated_by)
        SELECT p.org_id, a.branch_id, NULL, v_tmp, a.name_ar, a.name_en, a.level_no, a.status,
               a.created_at, a.created_by, a.updated_at, a.updated_by
          FROM ${APP}.acc_cost_centers a WHERE a.id = p.acc_id;
        FOR fk IN
          SELECT c.conrelid::regclass::text AS tbl, att.attname::text AS col
            FROM pg_constraint c
            JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = c.conkey[1]
           WHERE c.contype = 'f'
             AND c.confrelid = '${APP}.acc_cost_centers'::regclass
             AND array_length(c.conkey, 1) = 1
        LOOP
          EXECUTE format('UPDATE %s SET %I = $1 WHERE %I = $2', fk.tbl, fk.col, fk.col) USING p.org_id, p.acc_id;
        END LOOP;
        IF to_regclass('${APP}.acc_line_dimension_log') IS NOT NULL THEN
          UPDATE ${APP}.acc_line_dimension_log SET old_cost_center_id = p.org_id WHERE old_cost_center_id = p.acc_id;
          UPDATE ${APP}.acc_line_dimension_log SET new_cost_center_id = p.org_id WHERE new_cost_center_id = p.acc_id;
        END IF;
        DELETE FROM ${APP}.acc_cost_centers WHERE id = p.acc_id;
        UPDATE ${APP}.acc_cost_centers SET code = p.acc_code WHERE id = p.org_id;
        n := n + 1;
      END LOOP;

      /* 2. N6 centres -> N7 mirror (same id) */
      INSERT INTO ${APP}.acc_cost_centers
        (id, branch_id, parent_id, code, name_ar, name_en, level_no, status, created_at, created_by, updated_at)
      SELECT o.id, o.branch_id, o.parent_cost_center_id,
             CASE WHEN o.rn > 1 OR EXISTS (SELECT 1 FROM ${APP}.acc_cost_centers x WHERE lower(x.code) = lower(o.code) AND x.id <> o.id)
                  THEN left(o.code, 30) || '@' || left(COALESCE(b.code, 'BR'), 9)
                  ELSE o.code END,
             o.name_ar, o.name_en, o.level, o.status, o.created_at, o.created_by, o.updated_at
        FROM (SELECT oc.*, row_number() OVER (PARTITION BY lower(oc.code) ORDER BY oc.created_at, oc.id) AS rn
                FROM ${APP}.org_cost_centers oc) o
        LEFT JOIN ${APP}.branches b ON b.id = o.branch_id
      ON CONFLICT (id) DO UPDATE SET
        branch_id = EXCLUDED.branch_id,
        parent_id = EXCLUDED.parent_id,
        name_ar = EXCLUDED.name_ar,
        name_en = EXCLUDED.name_en,
        level_no = EXCLUDED.level_no,
        status = EXCLUDED.status;
      GET DIAGNOSTICS k = ROW_COUNT;
      n := n + k;

      /* 3. N7 centres that N6 does not know -> N6 */
      IF v_default IS NOT NULL THEN
        INSERT INTO ${APP}.org_cost_centers
          (id, branch_id, parent_cost_center_id, code, name_ar, name_en, level, status, created_by, created_at, updated_at)
        SELECT a.id, COALESCE(a.branch_id, v_default),
               (SELECT q.id FROM ${APP}.org_cost_centers q WHERE q.id = a.parent_id),
               CASE WHEN EXISTS (SELECT 1 FROM ${APP}.org_cost_centers y
                                  WHERE y.branch_id = COALESCE(a.branch_id, v_default) AND y.code = left(a.code, 30) AND y.id <> a.id)
                    THEN left(a.code, 23) || '~' || substr(md5(a.id::text), 1, 6)
                    ELSE left(a.code, 30) END,
               a.name_ar, a.name_en, LEAST(GREATEST(a.level_no, 1), 8), a.status,
               (SELECT u.id FROM ${APP}.sec_users u WHERE u.id = a.created_by),
               a.created_at, a.updated_at
          FROM ${APP}.acc_cost_centers a
         WHERE NOT EXISTS (SELECT 1 FROM ${APP}.org_cost_centers o WHERE o.id = a.id);
        GET DIAGNOSTICS k = ROW_COUNT;
        n := n + k;
      END IF;

      PERFORM set_config('glue.skip_cc_sync', 'off', true);

      RETURN n;
    END
    $$ LANGUAGE plpgsql;

    SELECT ${APP}.glue_resync_cost_centers();
  `);

  await knex.raw(`
    DO $$
    DECLARE
      r record;
      who text;
    BEGIN
      FOR r IN
        SELECT DISTINCT grantee
          FROM information_schema.table_privileges
         WHERE table_schema = 'app' AND table_name = 'acc_cost_centers'
           AND privilege_type = 'INSERT' AND grantee <> current_user
      LOOP
        who := CASE WHEN r.grantee = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(r.grantee) END;
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON app.glue_settings, app.glue_branch_cost_centers TO %s', who);
        EXECUTE format('GRANT EXECUTE ON FUNCTION app.glue_resync_cost_centers() TO %s', who);
      END LOOP;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_glue_acc_cc_sync ON ${APP}.acc_cost_centers;
    DROP TRIGGER IF EXISTS trg_glue_org_cc_deleted ON ${APP}.org_cost_centers;
    DROP TRIGGER IF EXISTS trg_glue_org_cc_sync ON ${APP}.org_cost_centers;
    DROP FUNCTION IF EXISTS ${APP}.glue_resync_cost_centers();
    DROP FUNCTION IF EXISTS ${APP}.glue_org_cc_deleted();
    DROP FUNCTION IF EXISTS ${APP}.glue_acc_cc_to_org();
    DROP FUNCTION IF EXISTS ${APP}.glue_org_cc_to_acc();

    DROP INDEX IF EXISTS ${APP}.ix_drc_reservations_table;
    ALTER TABLE ${APP}.drc_reservations
      DROP CONSTRAINT IF EXISTS ck_drc_rsv_table_source,
      DROP COLUMN IF EXISTS closed_at,
      DROP COLUMN IF EXISTS seated_at,
      DROP COLUMN IF EXISTS table_assigned_by,
      DROP COLUMN IF EXISTS table_assigned_at,
      DROP COLUMN IF EXISTS table_source;
    ALTER TABLE ${APP}.drc_reservation_settings
      DROP CONSTRAINT IF EXISTS ck_drc_rsv_grace,
      DROP CONSTRAINT IF EXISTS ck_drc_rsv_buffer,
      DROP COLUMN IF EXISTS no_show_grace_minutes,
      DROP COLUMN IF EXISTS table_buffer_minutes,
      DROP COLUMN IF EXISTS table_binding;

    UPDATE ${APP}.doc_numbering_settings SET wired = false
     WHERE doc_type IN (
       'inv_in', 'inv_out', 'inv_transfer', 'inv_count',
       'sal_quote', 'sal_order', 'sal_contract', 'sal_invoice', 'sal_receipt',
       'sal_credit_note', 'sal_delivery_note', 'sal_payment',
       'pur_request', 'pur_order', 'pur_receipt', 'pur_invoice'
     );

    DROP TABLE IF EXISTS ${APP}.glue_branch_cost_centers;
    DROP TABLE IF EXISTS ${APP}.glue_settings;
  `);
}

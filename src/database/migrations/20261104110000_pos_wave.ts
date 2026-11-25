import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS wave (W2_POS):
 * - pos_order_lines: held / fire_at / held_by / fire_error (FR-POS-057 hold and
 *   timed fire), void_disposition (FR-POS-054 waste vs stock returned).
 * - pos_kitchen_change_acks (FR-POS-060) + pos_wave_settings (escalation delay).
 * - pos_waste_log (FR-POS-054): what was thrown away after the kitchen made it.
 * - pos_quick_notes (FR-POS-044), pos_user_favorites (FR-POS-036),
 *   pos_plu_codes (FR-POS-035).
 * No sequences are created (uuid keys), so no sequence grants are needed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.pos_order_lines
      ADD COLUMN held boolean NOT NULL DEFAULT false,
      ADD COLUMN fire_at timestamptz NULL,
      ADD COLUMN held_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      ADD COLUMN fire_error varchar(300) NULL,
      ADD COLUMN void_disposition varchar(10) NULL,
      ADD CONSTRAINT ck_pos_order_lines_disposition CHECK (
        void_disposition IS NULL OR void_disposition IN ('returned','waste')
      );
    CREATE INDEX ix_pos_order_lines_held
      ON ${APP}.pos_order_lines (fire_at) WHERE held = true;

    CREATE TABLE ${APP}.pos_wave_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      ack_escalate_seconds integer NOT NULL DEFAULT 120,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_wave_settings_ack CHECK (
        ack_escalate_seconds BETWEEN 10 AND 3600
      )
    );

    CREATE TABLE ${APP}.pos_kitchen_change_acks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      station_id uuid NULL,
      change_type varchar(20) NOT NULL,
      summary varchar(300) NOT NULL,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      status varchar(15) NOT NULL DEFAULT 'pending',
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      escalated_at timestamptz NULL,
      acknowledged_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      acknowledged_at timestamptz NULL,
      CONSTRAINT ck_pos_kitchen_acks_type CHECK (
        change_type IN ('void','modifiers','swap','quantity','notes')
      ),
      CONSTRAINT ck_pos_kitchen_acks_status CHECK (
        status IN ('pending','escalated','acknowledged')
      )
    );
    CREATE INDEX ix_pos_kitchen_acks_open
      ON ${APP}.pos_kitchen_change_acks (branch_id, created_at)
      WHERE status <> 'acknowledged';
    CREATE INDEX ix_pos_kitchen_acks_order
      ON ${APP}.pos_kitchen_change_acks (order_id);

    CREATE TABLE ${APP}.pos_waste_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      item_name varchar(150) NOT NULL,
      quantity numeric(18,4) NOT NULL,
      cost numeric(18,4) NOT NULL DEFAULT 0,
      reason_code varchar(30) NOT NULL,
      reason text NULL,
      business_date date NOT NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_waste_log_qty CHECK (quantity > 0),
      CONSTRAINT ck_pos_waste_log_cost CHECK (cost >= 0)
    );
    CREATE INDEX ix_pos_waste_log_branch
      ON ${APP}.pos_waste_log (branch_id, business_date);

    CREATE TABLE ${APP}.pos_quick_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      text varchar(200) NOT NULL,
      sort_order integer NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_pos_quick_notes_text CHECK (length(btrim(text)) > 0)
    );
    CREATE UNIQUE INDEX ux_pos_quick_notes_text
      ON ${APP}.pos_quick_notes (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(text));

    CREATE TABLE ${APP}.pos_user_favorites (
      user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, branch_id, item_id)
    );

    CREATE TABLE ${APP}.pos_plu_codes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE CASCADE,
      code varchar(12) NOT NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_pos_plu_branch_code UNIQUE (branch_id, code),
      CONSTRAINT ux_pos_plu_branch_item UNIQUE (branch_id, item_id),
      CONSTRAINT ck_pos_plu_code CHECK (code ~ '^[A-Za-z0-9]{1,12}$')
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_plu_codes;
    DROP TABLE IF EXISTS ${APP}.pos_user_favorites;
    DROP TABLE IF EXISTS ${APP}.pos_quick_notes;
    DROP TABLE IF EXISTS ${APP}.pos_waste_log;
    DROP TABLE IF EXISTS ${APP}.pos_kitchen_change_acks;
    DROP TABLE IF EXISTS ${APP}.pos_wave_settings;
    DROP INDEX IF EXISTS ${APP}.ix_pos_order_lines_held;
    ALTER TABLE ${APP}.pos_order_lines
      DROP CONSTRAINT IF EXISTS ck_pos_order_lines_disposition,
      DROP COLUMN IF EXISTS void_disposition,
      DROP COLUMN IF EXISTS fire_error,
      DROP COLUMN IF EXISTS held_by,
      DROP COLUMN IF EXISTS fire_at,
      DROP COLUMN IF EXISTS held;
  `);
}

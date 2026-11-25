import type { Knex } from 'knex';

const APP = 'app';

/*
 * POS-1b — discounts and comps.
 *
 * Decisions (team lead, 2026-10-29): B1 discount before tax; B2 discount cap
 * by role from config (cashier 0, sales staff 10, branch manager 25, general
 * manager unlimited); B3 comp daily limit by amount (JOD), not by count;
 * B18 discounts add, they never replace.
 *
 * - pos_discount_policy: per role (and optionally per branch) the maximum
 *   discount percent and the daily comp amount. NULL = unlimited. The code
 *   holds defaults for roles without a row.
 * - pos_order_discounts: the discount as given (percent or amount, on the
 *   whole order or one line) with who asked and who approved.
 * - pos_order_discount_lines: how each discount is spread over the lines;
 *   recalculated whenever the lines change. pos_order_lines.discount_amount
 *   is the sum of the active allocations.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.pos_discount_policy (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      role_code varchar(60) NOT NULL,
      max_discount_percent numeric(5,2) NULL,
      comp_daily_limit numeric(18,4) NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_pos_discount_policy_percent CHECK (
        max_discount_percent IS NULL OR max_discount_percent BETWEEN 0 AND 100
      ),
      CONSTRAINT ck_pos_discount_policy_comp CHECK (
        comp_daily_limit IS NULL OR comp_daily_limit >= 0
      )
    );
    CREATE UNIQUE INDEX ux_pos_discount_policy
      ON ${APP}.pos_discount_policy (
        COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), role_code
      );

    CREATE TABLE ${APP}.pos_order_discounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      line_id uuid NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      source varchar(20) NOT NULL,
      kind varchar(10) NOT NULL,
      value numeric(18,4) NOT NULL,
      amount numeric(18,4) NOT NULL DEFAULT 0,
      reason_code varchar(30) NULL,
      reason text NULL,
      requested_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      status varchar(10) NOT NULL DEFAULT 'active',
      created_at timestamptz NOT NULL DEFAULT now(),
      removed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      removed_at timestamptz NULL,
      CONSTRAINT ck_pos_order_discounts_source CHECK (
        source IN ('manual','promotion','vip_auto','comp')
      ),
      CONSTRAINT ck_pos_order_discounts_kind CHECK (kind IN ('percent','amount')),
      CONSTRAINT ck_pos_order_discounts_value CHECK (
        value > 0 AND (kind <> 'percent' OR value <= 100)
      ),
      CONSTRAINT ck_pos_order_discounts_status CHECK (status IN ('active','removed'))
    );
    CREATE INDEX ix_pos_order_discounts_order ON ${APP}.pos_order_discounts (order_id, status);

    CREATE TABLE ${APP}.pos_order_discount_lines (
      discount_id uuid NOT NULL REFERENCES ${APP}.pos_order_discounts(id) ON DELETE CASCADE,
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      PRIMARY KEY (discount_id, line_id)
    );
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.pos_order_discount_lines;
    DROP TABLE IF EXISTS ${APP}.pos_order_discounts;
    DROP TABLE IF EXISTS ${APP}.pos_discount_policy;
  `);
}

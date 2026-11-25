import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * W4_TRF_WHS (2026-11-04) — transfers / warehouses / inventory wave.
 *
 *  FR-TRF-004  value tiers on approval levels (apr_policy_levels)
 *  FR-TRF-005  mandatory parent-branch approval (trf_settings + snapshot)
 *  FR-TRF-016  escalation log (trf_escalation_log)
 *  FR-TRF-017/018/019  pricing policy + Due-To / Due-From sub-ledger
 *  FR-TRF-025  recurring transfers (trf_recurring)
 *  FR-TRF-028  transfer suggestions from reorder alerts (trf_suggestions)
 *  FR-INV-010  general stock reservations (inv_stock_reservations)
 *  FR-WHS-003  allowed items per warehouse (whs_allowed_items)
 *  FR-WHS-004  temperature limits, FR-WHS-005 capacity (warehouses columns)
 *  FR-WHS-006  per-warehouse access grants (whs_access_grants)
 *  BR-WHS-12   warehouses.allow_negative_stock
 *
 * Every new behaviour is OFF by default: with the defaults below the
 * existing approvals / movements behave exactly as before.
 */
export async function up(knex: Knex): Promise<void> {
  /*
   * ---------- FR-TRF-004: value tiers on policy levels ----------
   * A level without min / max always applies. A level with a range
   * applies when the document amount is >= min_amount and < max_amount.
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.apr_policy_levels
      ADD COLUMN min_amount numeric(18,3) NULL,
      ADD COLUMN max_amount numeric(18,3) NULL,
      ADD CONSTRAINT chk_apr_policy_levels_amount CHECK (
        (min_amount IS NULL OR min_amount >= 0)
        AND (max_amount IS NULL OR max_amount > 0)
        AND (min_amount IS NULL OR max_amount IS NULL
             OR min_amount < max_amount)
      )
  `);

  /*
   * Snapshot taken at submit: the request keeps the limits it was
   * submitted with (SRS edge case of FR-TRF-004).
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_transfers
      ADD COLUMN estimated_value numeric(18,4) NULL,
      ADD COLUMN parent_approval_roles text[] NULL
  `);

  /*
   * ---------- settings (single row) ----------
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      require_parent_approval boolean NOT NULL DEFAULT false,
      parent_approval_role_codes text[] NOT NULL DEFAULT '{BRANCH_MANAGER}',
      escalation_enabled boolean NOT NULL DEFAULT true,
      approval_remind_after_hours integer NOT NULL DEFAULT 24,
      approval_escalate_after_hours integer NOT NULL DEFAULT 48,
      variance_escalate_after_hours integer NOT NULL DEFAULT 72,
      variance_escalate_2_after_hours integer NOT NULL DEFAULT 168,
      variance_bearer varchar(12) NOT NULL DEFAULT 'source',
      recurring_enabled boolean NOT NULL DEFAULT true,
      suggestions_enabled boolean NOT NULL DEFAULT true,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_trf_settings_single CHECK (id = 1),
      CONSTRAINT chk_trf_settings_hours CHECK (
        approval_remind_after_hours > 0
        AND approval_escalate_after_hours >= approval_remind_after_hours
        AND variance_escalate_after_hours > 0
        AND variance_escalate_2_after_hours >= variance_escalate_after_hours
      ),
      CONSTRAINT chk_trf_settings_bearer CHECK (
        variance_bearer IN ('source', 'destination', 'split')
      )
    )
  `);

  await knex.raw(`INSERT INTO ${APP_SCHEMA}.trf_settings (id) VALUES (1)`);

  /*
   * ---------- FR-TRF-016: escalation log ----------
   * One row per (entity, level, round): the job is idempotent.
   * resolved_at is filled when the item left the pending list, so the
   * time to resolve can be read from it.
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_escalation_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(20) NOT NULL,
      entity_id uuid NOT NULL,
      transfer_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.trf_transfers (id) ON DELETE CASCADE,
      level smallint NOT NULL,
      ref_key varchar(60) NOT NULL DEFAULT '',
      escalated_to varchar(30) NOT NULL,
      escalated_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz NULL,
      CONSTRAINT chk_trf_escalation_type CHECK (
        entity_type IN ('approval', 'variance')
      ),
      CONSTRAINT uq_trf_escalation UNIQUE (entity_type, entity_id, level, ref_key)
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_escalation_open
    ON ${APP_SCHEMA}.trf_escalation_log (entity_type, entity_id)
    WHERE resolved_at IS NULL
  `);

  /*
   * ---------- FR-TRF-018: transfer pricing policy ----------
   * No row = actual cost (default). A branch-pair row overrides the
   * restaurant-wide row (both branch ids NULL).
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_pricing_policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source_branch_id uuid NULL
        REFERENCES ${APP_SCHEMA}.branches (id) ON DELETE CASCADE,
      destination_branch_id uuid NULL
        REFERENCES ${APP_SCHEMA}.branches (id) ON DELETE CASCADE,
      pricing_method varchar(20) NOT NULL DEFAULT 'actual_cost',
      markup_percent numeric(7,3) NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      CONSTRAINT chk_trf_pricing_method CHECK (
        pricing_method IN ('actual_cost', 'markup_percent')
      ),
      CONSTRAINT chk_trf_pricing_markup CHECK (
        markup_percent >= 0 AND markup_percent <= 100
      ),
      CONSTRAINT chk_trf_pricing_pair CHECK (
        (source_branch_id IS NULL) = (destination_branch_id IS NULL)
      )
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_trf_pricing_scope
    ON ${APP_SCHEMA}.trf_pricing_policies (
      COALESCE(source_branch_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(destination_branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
    )
  `);

  /*
   * ---------- FR-TRF-017 / 019: Due-To / Due-From sub-ledger ----------
   * One row per goods-issue voucher between two different branches:
   * the source branch is owed (Due-From the destination), the
   * destination owes (Due-To the source). The price is a snapshot of
   * the policy at issue time (BR-TRF-12: never recalculated).
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_intercompany_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      transfer_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.trf_transfers (id) ON DELETE RESTRICT,
      voucher_id uuid NOT NULL UNIQUE
        REFERENCES ${APP_SCHEMA}.trf_vouchers (id) ON DELETE RESTRICT,
      due_from_branch_id uuid NOT NULL,
      due_to_branch_id uuid NOT NULL,
      pricing_method varchar(20) NOT NULL,
      markup_percent numeric(7,3) NOT NULL DEFAULT 0,
      cost_value numeric(18,4) NOT NULL,
      transfer_value numeric(18,4) NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'open',
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      settled_at timestamptz NULL,
      settled_by uuid NULL,
      settle_note varchar(500) NULL,
      CONSTRAINT chk_trf_ic_status CHECK (status IN ('open', 'settled'))
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_ic_status
    ON ${APP_SCHEMA}.trf_intercompany_entries (status, created_at)
  `);

  /*
   * ---------- FR-TRF-025: recurring transfers ----------
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_recurring (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      template_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.trf_templates (id) ON DELETE RESTRICT,
      frequency varchar(10) NOT NULL,
      weekday smallint NULL,
      day_of_month smallint NULL,
      next_run_on date NOT NULL,
      end_on date NULL,
      auto_submit boolean NOT NULL DEFAULT false,
      is_active boolean NOT NULL DEFAULT true,
      last_run_at timestamptz NULL,
      last_transfer_id uuid NULL,
      last_error varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NOT NULL,
      deleted_at timestamptz NULL,
      CONSTRAINT chk_trf_recurring_frequency CHECK (
        frequency IN ('daily', 'weekly', 'monthly')
      ),
      CONSTRAINT chk_trf_recurring_weekday CHECK (
        weekday IS NULL OR weekday BETWEEN 0 AND 6
      ),
      CONSTRAINT chk_trf_recurring_dom CHECK (
        day_of_month IS NULL OR day_of_month BETWEEN 1 AND 28
      )
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_trf_recurring_due
    ON ${APP_SCHEMA}.trf_recurring (next_run_on)
    WHERE is_active AND deleted_at IS NULL
  `);

  /*
   * ---------- FR-TRF-028: suggestions from reorder alerts ----------
   * One open suggestion per alert (the alert is the open reorder need).
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.trf_suggestions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.inv_reorder_alerts (id) ON DELETE CASCADE,
      item_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.inv_items (id) ON DELETE RESTRICT,
      source_warehouse_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.warehouses (id) ON DELETE CASCADE,
      destination_warehouse_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.warehouses (id) ON DELETE CASCADE,
      suggested_qty numeric(18,4) NOT NULL,
      source_available_qty numeric(18,4) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'open',
      transfer_id uuid NULL
        REFERENCES ${APP_SCHEMA}.trf_transfers (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      decided_at timestamptz NULL,
      decided_by uuid NULL,
      CONSTRAINT chk_trf_suggestions_status CHECK (
        status IN ('open', 'converted', 'dismissed', 'expired')
      ),
      CONSTRAINT chk_trf_suggestions_qty CHECK (suggested_qty > 0)
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_trf_suggestions_open_alert
    ON ${APP_SCHEMA}.trf_suggestions (alert_id)
    WHERE status = 'open'
  `);

  /*
   * ---------- FR-INV-010: general stock reservations ----------
   * qty is in the item base unit. consumed_qty + released_qty <= qty;
   * status 'active' while something is still held.
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.inv_stock_reservations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.inv_items (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.warehouses (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      consumed_qty numeric(18,4) NOT NULL DEFAULT 0,
      released_qty numeric(18,4) NOT NULL DEFAULT 0,
      source_type varchar(40) NOT NULL,
      source_ref_id uuid NULL,
      status varchar(12) NOT NULL DEFAULT 'active',
      notes varchar(500) NULL,
      expires_at timestamptz NULL,
      reserved_at timestamptz NOT NULL DEFAULT now(),
      reserved_by uuid NULL,
      closed_at timestamptz NULL,
      CONSTRAINT chk_inv_reservations_status CHECK (
        status IN ('active', 'consumed', 'released', 'expired')
      ),
      CONSTRAINT chk_inv_reservations_qty CHECK (
        qty > 0 AND consumed_qty >= 0 AND released_qty >= 0
        AND consumed_qty + released_qty <= qty
      )
    )
  `);

  await knex.raw(`
    CREATE INDEX idx_inv_reservations_active
    ON ${APP_SCHEMA}.inv_stock_reservations (item_id, warehouse_id)
    WHERE status = 'active'
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_inv_reservations_source
    ON ${APP_SCHEMA}.inv_stock_reservations
      (source_type, source_ref_id, item_id, warehouse_id)
    WHERE status = 'active' AND source_ref_id IS NOT NULL
  `);

  /*
   * ---------- warehouse rules (WHS-003 / 004 / 005 / BR-WHS-12) ----------
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.warehouses
      ADD COLUMN temp_min numeric(5,2) NULL,
      ADD COLUMN temp_max numeric(5,2) NULL,
      ADD COLUMN max_capacity numeric(18,4) NULL,
      ADD COLUMN capacity_unit_id uuid NULL,
      ADD COLUMN allowed_items_mode varchar(10) NOT NULL DEFAULT 'off',
      ADD COLUMN allow_negative_stock boolean NOT NULL DEFAULT true,
      ADD CONSTRAINT chk_warehouses_temp CHECK (
        temp_min IS NULL OR temp_max IS NULL OR temp_min < temp_max
      ),
      ADD CONSTRAINT chk_warehouses_capacity CHECK (
        max_capacity IS NULL OR max_capacity > 0
      ),
      ADD CONSTRAINT chk_warehouses_allowed_mode CHECK (
        allowed_items_mode IN ('off', 'warn', 'strict')
      )
  `);

  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.whs_allowed_items (
      warehouse_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.warehouses (id) ON DELETE CASCADE,
      item_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.inv_items (id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      PRIMARY KEY (warehouse_id, item_id)
    )
  `);

  /*
   * FR-WHS-006 — a warehouse with at least one valid grant is
   * restricted: only the granted users (level 'operate') may post
   * stock movements in it. No grants = branch scope only (as today).
   */
  await knex.raw(`
    CREATE TABLE ${APP_SCHEMA}.whs_access_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      warehouse_id uuid NOT NULL
        REFERENCES ${APP_SCHEMA}.warehouses (id) ON DELETE CASCADE,
      user_id uuid NOT NULL,
      access_level varchar(10) NOT NULL DEFAULT 'operate',
      expires_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid NULL,
      CONSTRAINT chk_whs_grants_level CHECK (
        access_level IN ('view', 'operate')
      ),
      CONSTRAINT uq_whs_grants UNIQUE (warehouse_id, user_id)
    )
  `);

  /*
   * Runtime role: USAGE on sequences is not needed (all ids are uuid);
   * tables inherit the schema default privileges like every other table.
   */
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.whs_access_grants`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.whs_allowed_items`);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.warehouses
      DROP CONSTRAINT IF EXISTS chk_warehouses_temp,
      DROP CONSTRAINT IF EXISTS chk_warehouses_capacity,
      DROP CONSTRAINT IF EXISTS chk_warehouses_allowed_mode,
      DROP COLUMN IF EXISTS temp_min,
      DROP COLUMN IF EXISTS temp_max,
      DROP COLUMN IF EXISTS max_capacity,
      DROP COLUMN IF EXISTS capacity_unit_id,
      DROP COLUMN IF EXISTS allowed_items_mode,
      DROP COLUMN IF EXISTS allow_negative_stock
  `);

  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.inv_stock_reservations`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_suggestions`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_recurring`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_intercompany_entries`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_pricing_policies`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_escalation_log`);
  await knex.raw(`DROP TABLE IF EXISTS ${APP_SCHEMA}.trf_settings`);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.trf_transfers
      DROP COLUMN IF EXISTS estimated_value,
      DROP COLUMN IF EXISTS parent_approval_roles
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.apr_policy_levels
      DROP CONSTRAINT IF EXISTS chk_apr_policy_levels_amount,
      DROP COLUMN IF EXISTS min_amount,
      DROP COLUMN IF EXISTS max_amount
  `);
}

import type { Knex } from 'knex';

const S = 'app';

/*
 * K2_PRD (2026-11-05) — production orders (FR-PRD-001..013).
 *
 * Additive on top of the RCP one-shot batch (rcp_production_batches):
 *  - prd_orders: planned -> in_progress (committed) -> closed
 *  - prd_pick_lines: pick list with picked_by (FR-PRD-011 / BR-PRD-12)
 *  - prd_variance_reasons: catalogue + GL mapping key (BR-PRD-06/08)
 *  - prd_order_spoilage: spoiled material linked to batch + supplier
 *  - prd_tolerances / prd_settings: recipe > category > branch > tenant
 *  - prd_reworks: transform item to item, approval threshold
 *  - prd_status_history, prd_order_journals, prd_order_transfers
 *  - rcp_production_batches.yield_pct widened to NUMERIC(18,4)
 *  - rcp_production_lines.picked_by (nullable)
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${S}.rcp_production_batches
    ALTER COLUMN yield_pct TYPE numeric(18,4)
  `);
  await knex.raw(`
    ALTER TABLE ${S}.rcp_production_lines
    ADD COLUMN IF NOT EXISTS picked_by uuid NULL
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_variance_reasons (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL UNIQUE,
      name_ar varchar(150) NOT NULL,
      name_en varchar(150) NOT NULL,
      category varchar(30) NOT NULL,
      requires_batch boolean NOT NULL DEFAULT false,
      gl_mapping_key varchar(40) NOT NULL DEFAULT 'waste_expense',
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_reason_category CHECK (category IN
        ('material_defect','operator_error','measurement','equipment','other')),
      CONSTRAINT chk_prd_reason_gl CHECK (gl_mapping_key IN
        ('waste_expense','inventory_adjustment','staff_meals'))
    )
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_no varchar(40) NOT NULL UNIQUE,
      status varchar(20) NOT NULL DEFAULT 'planned',
      source_type varchar(20) NOT NULL DEFAULT 'kitchen',
      recipe_id uuid NOT NULL REFERENCES ${S}.rcp_recipes (id) ON DELETE RESTRICT,
      version_id uuid NOT NULL REFERENCES ${S}.rcp_recipe_versions (id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      output_item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      station varchar(60) NULL,
      planned_qty numeric(18,4) NOT NULL,
      qty_uom_id uuid NOT NULL REFERENCES ${S}.uom_units (id) ON DELETE RESTRICT,
      planned_output_base_qty numeric(18,4) NOT NULL,
      estimated_cost numeric(18,4) NOT NULL DEFAULT 0,
      notes varchar(500) NULL,
      client_key varchar(100) NULL UNIQUE,
      production_batch_id uuid NULL REFERENCES ${S}.rcp_production_batches (id) ON DELETE RESTRICT,
      actual_qty numeric(18,4) NULL,
      actual_output_base_qty numeric(18,4) NULL,
      committed_by uuid NULL,
      committed_at timestamptz NULL,
      variance_qty numeric(18,4) NULL,
      variance_pct numeric(18,4) NULL,
      yield_pct numeric(18,4) NULL,
      tolerance_pct_snapshot numeric(18,4) NULL,
      tolerance_source varchar(20) NULL,
      within_tolerance boolean NULL,
      variance_reason_id uuid NULL REFERENCES ${S}.prd_variance_reasons (id) ON DELETE RESTRICT,
      variance_note varchar(500) NULL,
      financial_impact numeric(18,4) NOT NULL DEFAULT 0,
      journal_status varchar(24) NULL,
      journal_entry_id uuid NULL,
      closed_by uuid NULL,
      closed_at timestamptz NULL,
      reopen_count integer NOT NULL DEFAULT 0,
      cancelled_reason varchar(500) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_orders_status CHECK (status IN
        ('planned','in_progress','closed','cancelled')),
      CONSTRAINT chk_prd_orders_source CHECK (source_type IN
        ('kitchen','central_kitchen')),
      CONSTRAINT chk_prd_orders_qty CHECK (planned_qty > 0 AND planned_output_base_qty > 0)
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_orders_status ON ${S}.prd_orders (status, created_at DESC)
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_orders_branch ON ${S}.prd_orders (branch_id, closed_at)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_pick_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.prd_orders (id) ON DELETE CASCADE,
      inventory_item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      required_qty numeric(18,4) NOT NULL,
      suggested_batches jsonb NOT NULL DEFAULT '[]'::jsonb,
      status varchar(12) NOT NULL DEFAULT 'pending',
      picked_qty numeric(18,4) NULL,
      picked_by uuid NULL,
      picked_at timestamptz NULL,
      override_note varchar(300) NULL,
      sort_order integer NOT NULL DEFAULT 0,
      CONSTRAINT chk_prd_pick_status CHECK (status IN ('pending','picked'))
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_pick_order ON ${S}.prd_pick_lines (order_id)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_order_spoilage (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.prd_orders (id) ON DELETE CASCADE,
      reason_id uuid NOT NULL REFERENCES ${S}.prd_variance_reasons (id) ON DELETE RESTRICT,
      inventory_item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      batch_id uuid NULL REFERENCES ${S}.inv_batches (id) ON DELETE RESTRICT,
      supplier_id uuid NULL REFERENCES ${S}.pur_suppliers (id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      unit_cost numeric(18,4) NOT NULL DEFAULT 0,
      amount numeric(18,4) NOT NULL DEFAULT 0,
      notes varchar(300) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_spoilage_qty CHECK (qty > 0)
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_spoilage_order ON ${S}.prd_order_spoilage (order_id)
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_spoilage_supplier ON ${S}.prd_order_spoilage (supplier_id)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_tolerances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope_type varchar(10) NOT NULL,
      scope_ref uuid NULL,
      category_key varchar(40) NULL,
      tolerance_pct numeric(18,4) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_tol_scope CHECK (scope_type IN
        ('recipe','category','branch','tenant')),
      CONSTRAINT chk_prd_tol_pct CHECK (tolerance_pct >= 0 AND tolerance_pct <= 100)
    )
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_prd_tol_scope ON ${S}.prd_tolerances
    (scope_type, COALESCE(scope_ref, '00000000-0000-0000-0000-000000000000'::uuid),
     COALESCE(category_key, ''))
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_settings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE CASCADE,
      rework_approval_threshold numeric(18,4) NOT NULL DEFAULT 50,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_settings_threshold CHECK (rework_approval_threshold >= 0)
    )
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_prd_settings_branch ON ${S}.prd_settings
    (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
  `);
  await knex.raw(`
    INSERT INTO ${S}.prd_settings (branch_id, rework_approval_threshold)
    VALUES (NULL, 50)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_reworks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rework_no varchar(40) NOT NULL UNIQUE,
      order_id uuid NULL REFERENCES ${S}.prd_orders (id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${S}.warehouses (id) ON DELETE RESTRICT,
      source_item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      target_item_id uuid NOT NULL REFERENCES ${S}.inv_items (id) ON DELETE RESTRICT,
      source_qty numeric(18,4) NOT NULL,
      target_qty numeric(18,4) NOT NULL,
      expiry_date date NOT NULL,
      location_id uuid NULL,
      value_amount numeric(18,4) NOT NULL DEFAULT 0,
      threshold_snapshot numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL DEFAULT 'pending_approval',
      reason varchar(300) NOT NULL,
      requested_by uuid NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      decided_by uuid NULL,
      decided_at timestamptz NULL,
      decision_note varchar(300) NULL,
      CONSTRAINT chk_prd_rework_status CHECK (status IN
        ('pending_approval','applied','rejected')),
      CONSTRAINT chk_prd_rework_qty CHECK (source_qty > 0 AND target_qty > 0)
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_reworks_order ON ${S}.prd_reworks (order_id)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_status_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.prd_orders (id) ON DELETE CASCADE,
      from_status varchar(20) NULL,
      to_status varchar(20) NOT NULL,
      action varchar(20) NOT NULL,
      reason varchar(500) NULL,
      actor_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await knex.raw(`
    CREATE INDEX idx_prd_history_order ON ${S}.prd_status_history (order_id, created_at)
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_order_journals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.prd_orders (id) ON DELETE CASCADE,
      entry_id uuid NOT NULL,
      kind varchar(10) NOT NULL,
      amount numeric(18,4) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_prd_journal_kind CHECK (kind IN ('close','reversal'))
    )
  `);

  await knex.raw(`
    CREATE TABLE ${S}.prd_order_transfers (
      order_id uuid NOT NULL REFERENCES ${S}.prd_orders (id) ON DELETE CASCADE,
      transfer_id uuid NOT NULL REFERENCES ${S}.trf_transfers (id) ON DELETE RESTRICT,
      linked_by uuid NULL,
      linked_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (order_id, transfer_id)
    )
  `);

  /* default variance reasons (GL key chosen per category, BR-PRD-08) */
  await knex.raw(`
    INSERT INTO ${S}.prd_variance_reasons
      (code, name_ar, name_en, category, requires_batch, gl_mapping_key)
    VALUES
      ('MATERIAL_SPOILED', 'مادة غير صالحة', 'Spoiled / defective material', 'material_defect', true, 'waste_expense'),
      ('OPERATOR_ERROR', 'خطأ تشغيلي', 'Operator error', 'operator_error', false, 'inventory_adjustment'),
      ('MEASURE_ERROR', 'خطأ في القياس', 'Measurement error', 'measurement', false, 'inventory_adjustment'),
      ('EQUIPMENT_FAULT', 'عطل معدات', 'Equipment fault', 'equipment', false, 'waste_expense'),
      ('OTHER', 'سبب آخر', 'Other', 'other', false, 'inventory_adjustment')
  `);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'prd_order_transfers',
    'prd_order_journals',
    'prd_status_history',
    'prd_reworks',
    'prd_settings',
    'prd_tolerances',
    'prd_order_spoilage',
    'prd_pick_lines',
    'prd_orders',
    'prd_variance_reasons',
  ]) {
    await knex.raw(`DROP TABLE IF EXISTS ${S}.${table}`);
  }
  await knex.raw(`
    ALTER TABLE ${S}.rcp_production_lines DROP COLUMN IF EXISTS picked_by
  `);
  await knex.raw(`
    ALTER TABLE ${S}.rcp_production_batches
    ALTER COLUMN yield_pct TYPE numeric(7,2)
  `);
}

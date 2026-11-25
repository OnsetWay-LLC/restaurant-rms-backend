import type { Knex } from 'knex';

const S = 'app';

/*
 * PPL — production planning and the recipe change cycle (wave 2, K3_PPL).
 * All keys are uuid, so there is no sequence to grant to the runtime role.
 * AI demand forecasting (FR-PPL-001..003) is out of scope: plan lines are
 * suggested from production history or typed by hand.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.ppl_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      cfo_cost_delta_threshold_pct numeric(6,2) NOT NULL DEFAULT 10,
      sensory_pass_score numeric(3,2) NOT NULL DEFAULT 3.50,
      monitoring_days integer NOT NULL DEFAULT 14,
      monitor_threshold_pct numeric(6,2) NOT NULL DEFAULT 10,
      monitor_critical_days integer NOT NULL DEFAULT 3,
      strict_maker_checker boolean NOT NULL DEFAULT false,
      capacity_alert_pct numeric(5,2) NOT NULL DEFAULT 90,
      deviation_note_pct numeric(5,2) NOT NULL DEFAULT 30,
      readiness_min_pct numeric(5,2) NOT NULL DEFAULT 80,
      waste_repeat_count integer NOT NULL DEFAULT 3,
      waste_repeat_days integer NOT NULL DEFAULT 14,
      escalation_days integer NOT NULL DEFAULT 30,
      yield_alert_pct numeric(6,2) NOT NULL DEFAULT 5,
      yield_alert_periods integer NOT NULL DEFAULT 3,
      prefer_transfer boolean NOT NULL DEFAULT true,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT chk_ppl_settings_single CHECK (id = 1),
      CONSTRAINT chk_ppl_settings_monitoring CHECK (monitoring_days BETWEEN 7 AND 30),
      CONSTRAINT chk_ppl_settings_sensory CHECK (sensory_pass_score BETWEEN 1 AND 5)
    );
    INSERT INTO ${S}.ppl_settings (id) VALUES (1);

    CREATE TABLE ${S}.ppl_item_params (
      item_id uuid PRIMARY KEY REFERENCES ${S}.inv_items(id) ON DELETE CASCADE,
      batch_size numeric(18,4) NULL,
      shelf_life_days integer NULL,
      min_order_qty numeric(18,4) NULL,
      lead_time_days integer NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      CONSTRAINT chk_ppl_item_params CHECK (
        (batch_size IS NULL OR batch_size > 0) AND (shelf_life_days IS NULL OR shelf_life_days > 0)
        AND (min_order_qty IS NULL OR min_order_qty >= 0) AND (lead_time_days IS NULL OR lead_time_days >= 0)
      )
    );

    CREATE TABLE ${S}.ppl_recipe_params (
      recipe_id uuid PRIMARY KEY REFERENCES ${S}.rcp_recipes(id) ON DELETE CASCADE,
      station_id uuid NULL REFERENCES ${S}.kds_stations(id) ON DELETE SET NULL,
      minutes_per_batch numeric(9,2) NULL,
      batch_size numeric(18,4) NULL,
      is_plannable boolean NOT NULL DEFAULT true,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      CONSTRAINT chk_ppl_recipe_params CHECK (
        (minutes_per_batch IS NULL OR minutes_per_batch >= 0) AND (batch_size IS NULL OR batch_size > 0)
      )
    );

    CREATE TABLE ${S}.ppl_station_capacity (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE CASCADE,
      station_id uuid NOT NULL REFERENCES ${S}.kds_stations(id) ON DELETE CASCADE,
      shift_template_id uuid NULL REFERENCES ${S}.att_shift_templates(id) ON DELETE CASCADE,
      capacity_minutes integer NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_capacity CHECK (capacity_minutes > 0)
    );
    CREATE UNIQUE INDEX uq_ppl_station_capacity
      ON ${S}.ppl_station_capacity (station_id, COALESCE(shift_template_id, '00000000-0000-0000-0000-000000000000'::uuid));

    CREATE TABLE ${S}.ppl_production_plans (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_no varchar(40) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      plan_type varchar(10) NOT NULL,
      period_start date NOT NULL,
      period_end date NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'draft',
      parent_plan_id uuid NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE RESTRICT,
      notes varchar(500) NULL,
      all_manual boolean NOT NULL DEFAULT false,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      frozen_by uuid NULL,
      frozen_at timestamptz NULL,
      closed_at timestamptz NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(300) NULL,
      CONSTRAINT chk_ppl_plans_type CHECK (plan_type IN ('daily', 'weekly')),
      CONSTRAINT chk_ppl_plans_status CHECK (status IN ('draft', 'approved', 'frozen', 'closed', 'cancelled')),
      CONSTRAINT chk_ppl_plans_period CHECK (period_end >= period_start)
    );
    CREATE UNIQUE INDEX uq_ppl_plans_active
      ON ${S}.ppl_production_plans (branch_id, plan_type, period_start)
      WHERE parent_plan_id IS NULL AND status IN ('draft', 'approved', 'frozen');
    CREATE INDEX idx_ppl_plans_branch ON ${S}.ppl_production_plans (branch_id, period_start);

    CREATE TABLE ${S}.ppl_production_plan_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      recipe_id uuid NOT NULL REFERENCES ${S}.rcp_recipes(id) ON DELETE RESTRICT,
      plan_date date NOT NULL,
      planned_qty numeric(18,4) NOT NULL,
      suggested_qty numeric(18,4) NULL,
      source varchar(10) NOT NULL DEFAULT 'manual',
      deviation_note varchar(300) NULL,
      recipe_unavailable boolean NOT NULL DEFAULT false,
      station_id uuid NULL REFERENCES ${S}.kds_stations(id) ON DELETE SET NULL,
      shift_template_id uuid NULL REFERENCES ${S}.att_shift_templates(id) ON DELETE SET NULL,
      note varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT chk_ppl_lines_qty CHECK (planned_qty >= 0),
      CONSTRAINT chk_ppl_lines_source CHECK (source IN ('history', 'manual')),
      CONSTRAINT uq_ppl_lines UNIQUE (plan_id, recipe_id, plan_date)
    );

    CREATE TABLE ${S}.ppl_recipe_snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      recipe_id uuid NOT NULL,
      version_id uuid NOT NULL,
      snapshot_payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_ppl_snapshot UNIQUE (plan_id, recipe_id)
    );

    CREATE TABLE ${S}.ppl_plan_requirements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items(id) ON DELETE RESTRICT,
      kind varchar(12) NOT NULL,
      level integer NOT NULL,
      gross_qty numeric(18,4) NOT NULL,
      stock_qty numeric(18,4) NOT NULL DEFAULT 0,
      incoming_qty numeric(18,4) NOT NULL DEFAULT 0,
      net_qty numeric(18,4) NOT NULL DEFAULT 0,
      needed_date date NOT NULL,
      computed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_req_kind CHECK (kind IN ('raw', 'intermediate')),
      CONSTRAINT uq_ppl_requirements UNIQUE (plan_id, item_id)
    );

    CREATE TABLE ${S}.ppl_suggestions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      kind varchar(10) NOT NULL,
      item_id uuid NOT NULL REFERENCES ${S}.inv_items(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      from_branch_id uuid NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      supplier_id uuid NULL REFERENCES ${S}.pur_suppliers(id) ON DELETE SET NULL,
      shortage_qty numeric(18,4) NOT NULL,
      suggested_qty numeric(18,4) NOT NULL,
      needed_date date NOT NULL,
      order_by_date date NULL,
      flags text[] NOT NULL DEFAULT '{}',
      status varchar(12) NOT NULL DEFAULT 'open',
      converted_ref_type varchar(20) NULL,
      converted_ref_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz NULL,
      resolved_by uuid NULL,
      CONSTRAINT chk_ppl_sugg_kind CHECK (kind IN ('purchase', 'transfer')),
      CONSTRAINT chk_ppl_sugg_status CHECK (status IN ('open', 'converted', 'dismissed'))
    );
    CREATE INDEX idx_ppl_sugg_plan ON ${S}.ppl_suggestions (plan_id, status);

    CREATE TABLE ${S}.ppl_schedule_slots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      line_id uuid NOT NULL REFERENCES ${S}.ppl_production_plan_lines(id) ON DELETE CASCADE,
      plan_date date NOT NULL,
      station_id uuid NULL REFERENCES ${S}.kds_stations(id) ON DELETE SET NULL,
      shift_template_id uuid NULL REFERENCES ${S}.att_shift_templates(id) ON DELETE SET NULL,
      batches integer NOT NULL DEFAULT 1,
      minutes numeric(9,2) NOT NULL DEFAULT 0,
      overridden boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_ppl_slot_line UNIQUE (line_id)
    );
    CREATE INDEX idx_ppl_slots_plan ON ${S}.ppl_schedule_slots (plan_id, plan_date);

    CREATE TABLE ${S}.ppl_prep_sheets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id uuid NOT NULL REFERENCES ${S}.ppl_production_plans(id) ON DELETE CASCADE,
      plan_date date NOT NULL,
      station_id uuid NULL REFERENCES ${S}.kds_stations(id) ON DELETE SET NULL,
      shift_template_id uuid NULL REFERENCES ${S}.att_shift_templates(id) ON DELETE SET NULL,
      status varchar(10) NOT NULL DEFAULT 'draft',
      revision integer NOT NULL DEFAULT 1,
      changed_after_issue boolean NOT NULL DEFAULT false,
      issued_at timestamptz NULL,
      issued_by uuid NULL,
      CONSTRAINT chk_ppl_sheet_status CHECK (status IN ('draft', 'issued'))
    );
    CREATE UNIQUE INDEX uq_ppl_prep_sheets ON ${S}.ppl_prep_sheets (
      plan_id, plan_date,
      COALESCE(station_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(shift_template_id, '00000000-0000-0000-0000-000000000000'::uuid)
    );

    CREATE TABLE ${S}.ppl_execution_links (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      line_id uuid NOT NULL REFERENCES ${S}.ppl_production_plan_lines(id) ON DELETE CASCADE,
      source_type varchar(12) NOT NULL,
      source_id uuid NULL,
      actual_qty numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(20) NULL,
      variance_cause varchar(40) NULL,
      variance_note varchar(300) NULL,
      synced_at timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_link_source CHECK (source_type IN ('rcp_batch', 'prd_order', 'manual')),
      CONSTRAINT chk_ppl_link_qty CHECK (actual_qty >= 0)
    );
    CREATE UNIQUE INDEX uq_ppl_link_source ON ${S}.ppl_execution_links (line_id, source_type, source_id)
      WHERE source_id IS NOT NULL;

    CREATE TABLE ${S}.ppl_change_proposals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_no varchar(40) NOT NULL UNIQUE,
      recipe_id uuid NOT NULL REFERENCES ${S}.rcp_recipes(id) ON DELETE RESTRICT,
      base_version_id uuid NULL REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE RESTRICT,
      proposed_version_id uuid NOT NULL REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE RESTRICT,
      status varchar(20) NOT NULL DEFAULT 'draft',
      rationale text NOT NULL,
      yield_impact_note varchar(500) NULL,
      cost_current numeric(18,4) NULL,
      cost_proposed numeric(18,4) NULL,
      delta_pct numeric(9,2) NULL,
      cost_evaluated_at timestamptz NULL,
      cfo_required boolean NOT NULL DEFAULT false,
      effective_date date NULL,
      previous_version_id uuid NULL,
      rejected_reason varchar(500) NULL,
      published_at timestamptz NULL,
      published_by uuid NULL,
      publish_key varchar(100) NULL,
      rolled_back_at timestamptz NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT chk_ppl_prop_status CHECK (status IN (
        'draft', 'cost_evaluated', 'trial_documented', 'chef_review', 'cfo_review',
        'approved', 'scheduled', 'published', 'rejected', 'cancelled', 'rolled_back')),
      CONSTRAINT uq_ppl_prop_version UNIQUE (proposed_version_id)
    );
    CREATE UNIQUE INDEX uq_ppl_prop_open ON ${S}.ppl_change_proposals (recipe_id)
      WHERE status IN ('draft', 'cost_evaluated', 'trial_documented', 'chef_review', 'cfo_review', 'approved', 'scheduled');

    CREATE TABLE ${S}.ppl_change_approvals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      approval_level varchar(16) NOT NULL,
      decision varchar(10) NOT NULL,
      note varchar(500) NULL,
      delta_pct_at_decision numeric(9,2) NULL,
      decided_by uuid NOT NULL,
      decided_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_appr_level CHECK (approval_level IN ('chef_executive', 'cfo')),
      CONSTRAINT chk_ppl_appr_decision CHECK (decision IN ('approved', 'rejected'))
    );

    CREATE TABLE ${S}.ppl_trial_batches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      batch_date date NOT NULL,
      quantity numeric(18,4) NOT NULL,
      yield_pct numeric(7,2) NULL,
      cost_total numeric(18,4) NULL,
      outcome varchar(20) NOT NULL,
      notes varchar(500) NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_trial_outcome CHECK (outcome IN ('acceptable', 'needs_adjustment', 'failed')),
      CONSTRAINT chk_ppl_trial_qty CHECK (quantity > 0)
    );

    CREATE TABLE ${S}.ppl_sensory_evaluations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      trial_batch_id uuid NOT NULL REFERENCES ${S}.ppl_trial_batches(id) ON DELETE CASCADE,
      evaluator_id uuid NOT NULL,
      scores jsonb NOT NULL,
      overall_score numeric(4,2) NOT NULL,
      passed boolean NOT NULL,
      comments varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_ppl_sensory UNIQUE (trial_batch_id, evaluator_id)
    );

    CREATE TABLE ${S}.ppl_training_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      station_id uuid NULL REFERENCES ${S}.kds_stations(id) ON DELETE SET NULL,
      session_date date NOT NULL,
      trainer_id uuid NULL,
      attendee_count integer NOT NULL DEFAULT 0,
      readiness_pct numeric(5,2) NOT NULL DEFAULT 0,
      notes varchar(500) NULL,
      voided_at timestamptz NULL,
      voided_by uuid NULL,
      void_reason varchar(300) NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_training CHECK (attendee_count >= 0 AND readiness_pct BETWEEN 0 AND 100)
    );

    CREATE TABLE ${S}.ppl_release_monitoring (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL UNIQUE REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      recipe_id uuid NOT NULL,
      version_id uuid NOT NULL,
      start_date date NOT NULL,
      end_date date NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'active',
      consecutive_over integer NOT NULL DEFAULT 0,
      closed_at timestamptz NULL,
      CONSTRAINT chk_ppl_monitor_status CHECK (status IN ('active', 'critical', 'closed'))
    );

    CREATE TABLE ${S}.ppl_monitoring_days (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      monitoring_id uuid NOT NULL REFERENCES ${S}.ppl_release_monitoring(id) ON DELETE CASCADE,
      day date NOT NULL,
      batches integer NOT NULL DEFAULT 0,
      avg_yield_pct numeric(7,2) NULL,
      expected_yield_pct numeric(7,2) NULL,
      deviation_pct numeric(9,2) NULL,
      over_threshold boolean NOT NULL DEFAULT false,
      CONSTRAINT uq_ppl_monitor_day UNIQUE (monitoring_id, day)
    );

    CREATE TABLE ${S}.ppl_rollbacks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE RESTRICT,
      recipe_id uuid NOT NULL,
      from_version_id uuid NOT NULL,
      restored_from_version_id uuid NOT NULL,
      new_version_id uuid NOT NULL,
      reason varchar(500) NOT NULL,
      requested_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${S}.ppl_propagations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      proposal_id uuid NOT NULL REFERENCES ${S}.ppl_change_proposals(id) ON DELETE CASCADE,
      rollback_id uuid NULL REFERENCES ${S}.ppl_rollbacks(id) ON DELETE CASCADE,
      action varchar(12) NOT NULL,
      branch_recipe_id uuid NOT NULL,
      branch_id uuid NULL,
      result varchar(24) NOT NULL,
      new_version_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_prop_action CHECK (action IN ('publish', 'rollback'))
    );

    CREATE TABLE ${S}.ppl_waste_attributions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      movement_id uuid NULL,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      recipe_id uuid NULL,
      station_id uuid NULL,
      item_id uuid NULL,
      root_cause varchar(30) NOT NULL,
      impact_value numeric(18,4) NOT NULL DEFAULT 0,
      incident_at timestamptz NOT NULL DEFAULT now(),
      notes varchar(500) NULL,
      attributed_by uuid NOT NULL,
      attributed_at timestamptz NOT NULL DEFAULT now(),
      superseded_by uuid NULL,
      CONSTRAINT chk_ppl_waste_cause CHECK (root_cause IN (
        'recipe_defect', 'execution_error', 'forecast_error', 'storage', 'supplier_quality', 'equipment', 'other'))
    );
    CREATE UNIQUE INDEX uq_ppl_waste_movement ON ${S}.ppl_waste_attributions (movement_id)
      WHERE movement_id IS NOT NULL AND superseded_by IS NULL;
    CREATE INDEX idx_ppl_waste_recipe ON ${S}.ppl_waste_attributions (recipe_id, root_cause, incident_at);

    CREATE TABLE ${S}.ppl_alerts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_type varchar(30) NOT NULL,
      severity varchar(10) NOT NULL DEFAULT 'warning',
      branch_id uuid NULL,
      recipe_id uuid NULL,
      ref_id uuid NULL,
      message varchar(500) NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      status varchar(10) NOT NULL DEFAULT 'open',
      dedupe_key varchar(200) NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz NULL,
      resolved_by uuid NULL,
      CONSTRAINT chk_ppl_alert_sev CHECK (severity IN ('info', 'warning', 'critical')),
      CONSTRAINT chk_ppl_alert_status CHECK (status IN ('open', 'resolved'))
    );
    CREATE INDEX idx_ppl_alerts_open ON ${S}.ppl_alerts (status, branch_id);

    CREATE TABLE ${S}.ppl_improvement_actions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title varchar(200) NOT NULL,
      description varchar(1000) NULL,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      station_id uuid NULL,
      recipe_id uuid NULL,
      source_alert_id uuid NULL REFERENCES ${S}.ppl_alerts(id) ON DELETE SET NULL,
      severity varchar(10) NOT NULL DEFAULT 'info',
      status varchar(12) NOT NULL DEFAULT 'open',
      owner_user_id uuid NULL,
      due_date date NULL,
      last_activity_at timestamptz NOT NULL DEFAULT now(),
      escalated_count integer NOT NULL DEFAULT 0,
      last_escalated_at timestamptz NULL,
      closed_at timestamptz NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_ppl_action_sev CHECK (severity IN ('info', 'warning', 'critical')),
      CONSTRAINT chk_ppl_action_status CHECK (status IN ('open', 'in_progress', 'done', 'cancelled'))
    );
    CREATE INDEX idx_ppl_actions_open ON ${S}.ppl_improvement_actions (status, branch_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${S}.ppl_improvement_actions;
    DROP TABLE IF EXISTS ${S}.ppl_alerts;
    DROP TABLE IF EXISTS ${S}.ppl_waste_attributions;
    DROP TABLE IF EXISTS ${S}.ppl_propagations;
    DROP TABLE IF EXISTS ${S}.ppl_rollbacks;
    DROP TABLE IF EXISTS ${S}.ppl_monitoring_days;
    DROP TABLE IF EXISTS ${S}.ppl_release_monitoring;
    DROP TABLE IF EXISTS ${S}.ppl_training_sessions;
    DROP TABLE IF EXISTS ${S}.ppl_sensory_evaluations;
    DROP TABLE IF EXISTS ${S}.ppl_trial_batches;
    DROP TABLE IF EXISTS ${S}.ppl_change_approvals;
    DROP TABLE IF EXISTS ${S}.ppl_change_proposals;
    DROP TABLE IF EXISTS ${S}.ppl_execution_links;
    DROP TABLE IF EXISTS ${S}.ppl_prep_sheets;
    DROP TABLE IF EXISTS ${S}.ppl_schedule_slots;
    DROP TABLE IF EXISTS ${S}.ppl_suggestions;
    DROP TABLE IF EXISTS ${S}.ppl_plan_requirements;
    DROP TABLE IF EXISTS ${S}.ppl_recipe_snapshots;
    DROP TABLE IF EXISTS ${S}.ppl_production_plan_lines;
    DROP TABLE IF EXISTS ${S}.ppl_production_plans;
    DROP TABLE IF EXISTS ${S}.ppl_station_capacity;
    DROP TABLE IF EXISTS ${S}.ppl_recipe_params;
    DROP TABLE IF EXISTS ${S}.ppl_item_params;
    DROP TABLE IF EXISTS ${S}.ppl_settings;
  `);
}

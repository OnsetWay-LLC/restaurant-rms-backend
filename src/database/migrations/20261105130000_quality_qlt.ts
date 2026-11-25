import type { Knex } from 'knex';

const APP = 'app';

/*
 * QLT (K4_QLT, wave 2) - quality, waste, HACCP, trace / recall, staff
 * meals, complaints, recipe compliance index, daily variance, unified
 * quality alerts and segregation of duties.
 *
 * - qlt_waste_logs: value is ALWAYS computed from the batch unit cost
 *   (BR-QLT-03); above the branch threshold the row is pending_approval
 *   and the stock is not touched until the approval (BR-QLT-04).
 * - qlt_temperature_logs: append-only (trigger); a correction is a new
 *   row that points to the original (BR-QLT-11).
 * - qlt_batch_holds: hold -> recall; the stock side reuses
 *   inv_batches.is_blocked (BR-INV-05).
 * - No tenant_id / RLS (one restaurant per database).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    /* ---------------- settings ---------------- */
    CREATE TABLE ${APP}.qlt_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      variance_review_threshold_pct numeric(7,2) NOT NULL DEFAULT 5,
      waste_repeat_count integer NOT NULL DEFAULT 3,
      waste_repeat_days integer NOT NULL DEFAULT 7,
      complaint_pattern_count integer NOT NULL DEFAULT 5,
      complaint_pattern_days integer NOT NULL DEFAULT 7,
      compliance_alert_threshold numeric(5,2) NOT NULL DEFAULT 80,
      compliance_alert_window integer NOT NULL DEFAULT 10,
      compliance_default_tolerance_pct numeric(5,2) NOT NULL DEFAULT 5,
      haccp_overdue_grace_minutes integer NOT NULL DEFAULT 10,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_settings_single CHECK (id = 1),
      CONSTRAINT ck_qlt_settings_values CHECK (
        variance_review_threshold_pct >= 0 AND waste_repeat_count >= 1
        AND waste_repeat_days >= 1 AND complaint_pattern_count >= 1
        AND complaint_pattern_days >= 1 AND compliance_alert_window >= 1
        AND compliance_alert_threshold BETWEEN 0 AND 100
        AND compliance_default_tolerance_pct >= 0
        AND haccp_overdue_grace_minutes >= 0
      )
    );
    INSERT INTO ${APP}.qlt_settings (id) VALUES (1);

    /* ---------------- audit trail ---------------- */
    CREATE TABLE ${APP}.qlt_audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity varchar(40) NOT NULL,
      entity_id uuid NULL,
      action varchar(40) NOT NULL,
      before_value jsonb NULL,
      after_value jsonb NULL,
      reason text NULL,
      actor_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_qlt_audit_entity ON ${APP}.qlt_audit_events (entity, entity_id, created_at);

    /* ---------------- waste ---------------- */
    CREATE TABLE ${APP}.qlt_waste_reasons (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL,
      name_ar varchar(150) NOT NULL,
      name_en varchar(150) NOT NULL,
      stages text[] NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      sort_order integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_qlt_waste_reasons_stages CHECK (
        cardinality(stages) > 0
        AND stages <@ ARRAY['receiving','storage','prep','cooking','service','expiry']::text[]
      )
    );
    CREATE UNIQUE INDEX ux_qlt_waste_reasons_code ON ${APP}.qlt_waste_reasons (lower(code));

    INSERT INTO ${APP}.qlt_waste_reasons (code, name_ar, name_en, stages, sort_order) VALUES
      ('spoilage', 'تلف', 'Spoilage', ARRAY['receiving','storage','prep','cooking','service'], 1),
      ('expired', 'انتهاء صلاحية', 'Expired', ARRAY['storage','expiry'], 2),
      ('prep_error', 'خطأ تحضير', 'Preparation error', ARRAY['prep','cooking'], 3),
      ('overproduction', 'إنتاج زائد', 'Overproduction', ARRAY['prep','cooking','service'], 4),
      ('dropped_broken', 'سقوط / كسر', 'Dropped / broken', ARRAY['receiving','storage','prep','cooking','service'], 5),
      ('customer_return', 'إرجاع زبون', 'Customer return', ARRAY['service'], 6),
      ('other', 'أخرى', 'Other', ARRAY['receiving','storage','prep','cooking','service','expiry'], 7);

    CREATE TABLE ${APP}.qlt_waste_policy (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      approval_threshold numeric(18,4) NOT NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_waste_policy_threshold CHECK (approval_threshold >= 0)
    );
    CREATE UNIQUE INDEX ux_qlt_waste_policy_branch
      ON ${APP}.qlt_waste_policy (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid));
    INSERT INTO ${APP}.qlt_waste_policy (branch_id, approval_threshold) VALUES (NULL, 50.0000);

    CREATE TABLE ${APP}.qlt_waste_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      warehouse_id uuid NOT NULL REFERENCES ${APP}.warehouses(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${APP}.inv_items(id) ON DELETE RESTRICT,
      batch_id uuid NOT NULL REFERENCES ${APP}.inv_batches(id) ON DELETE RESTRICT,
      location_id uuid NULL,
      stage varchar(20) NOT NULL,
      reason_id uuid NOT NULL REFERENCES ${APP}.qlt_waste_reasons(id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      uom_id uuid NOT NULL REFERENCES ${APP}.uom_units(id) ON DELETE RESTRICT,
      unit_cost numeric(18,4) NOT NULL,
      cost_value numeric(18,4) NOT NULL,
      status varchar(20) NOT NULL,
      production_ref_type varchar(30) NULL,
      production_order_id uuid NULL,
      notes varchar(500) NULL,
      client_generated_id varchar(64) NULL,
      movement_ids uuid[] NOT NULL DEFAULT '{}',
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_at timestamptz NULL,
      self_approved boolean NOT NULL DEFAULT false,
      rejected_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      rejected_at timestamptz NULL,
      reject_reason varchar(500) NULL,
      voided_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      voided_at timestamptz NULL,
      void_reason varchar(500) NULL,
      CONSTRAINT ck_qlt_waste_logs_stage CHECK (
        stage IN ('receiving','storage','prep','cooking','service','expiry')
      ),
      CONSTRAINT ck_qlt_waste_logs_status CHECK (
        status IN ('pending_approval','approved','rejected','voided')
      ),
      CONSTRAINT ck_qlt_waste_logs_qty CHECK (qty > 0),
      CONSTRAINT ck_qlt_waste_logs_cost CHECK (unit_cost >= 0 AND cost_value >= 0)
    );
    CREATE UNIQUE INDEX ux_qlt_waste_logs_client ON ${APP}.qlt_waste_logs (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_qlt_waste_logs_branch_date ON ${APP}.qlt_waste_logs (branch_id, business_date);
    CREATE INDEX ix_qlt_waste_logs_batch ON ${APP}.qlt_waste_logs (batch_id);
    CREATE INDEX ix_qlt_waste_logs_item ON ${APP}.qlt_waste_logs (branch_id, item_id, created_at);
    CREATE INDEX ix_qlt_waste_logs_status ON ${APP}.qlt_waste_logs (status, branch_id);

    /* ---------------- segregation of duties ---------------- */
    CREATE TABLE ${APP}.qlt_segregation_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL UNIQUE,
      name_ar varchar(150) NOT NULL,
      name_en varchar(150) NOT NULL,
      create_permission varchar(80) NOT NULL,
      approve_permission varchar(80) NOT NULL,
      is_enabled boolean NOT NULL DEFAULT true,
      exempt_branch_ids uuid[] NOT NULL DEFAULT '{}',
      exemption_reason text NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO ${APP}.qlt_segregation_rules
      (code, name_ar, name_en, create_permission, approve_permission) VALUES
      ('waste_log', 'تسجيل واعتماد الهدر', 'Waste log create / approve', 'qlt.waste_log.create', 'qlt.waste_log.approve'),
      ('staff_meal', 'تسجيل واعتماد وجبات الموظفين', 'Staff meal create / approve', 'qlt.staff_meal.create', 'qlt.staff_meal.approve'),
      ('batch_hold', 'حجز وإطلاق الدفعات', 'Batch hold create / release', 'qlt.batch_hold.create', 'qlt.batch_hold.release'),
      ('complaint', 'تسجيل وإغلاق الشكاوى', 'Complaint create / resolve', 'qlt.complaint.create', 'qlt.complaint.resolve');
    UPDATE ${APP}.qlt_segregation_rules SET is_enabled = false WHERE code = 'complaint';

    /* ---------------- alerts ---------------- */
    CREATE TABLE ${APP}.qlt_alert_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type varchar(40) NOT NULL UNIQUE,
      name_ar varchar(150) NOT NULL,
      name_en varchar(150) NOT NULL,
      severity varchar(10) NOT NULL,
      is_enabled boolean NOT NULL DEFAULT true,
      escalate_after_minutes integer NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_alert_rules_sev CHECK (severity IN ('info','warning','critical')),
      CONSTRAINT ck_qlt_alert_rules_esc CHECK (escalate_after_minutes IS NULL OR escalate_after_minutes >= 1)
    );
    INSERT INTO ${APP}.qlt_alert_rules (event_type, name_ar, name_en, severity, escalate_after_minutes) VALUES
      ('temp_breach', 'قراءة حرارة حرجة', 'Critical temperature reading', 'critical', 15),
      ('haccp_overdue', 'فحص HACCP متأخر', 'HACCP check overdue', 'warning', NULL),
      ('waste_pending_approval', 'هدر بانتظار الاعتماد', 'Waste awaiting approval', 'info', NULL),
      ('waste_repeated', 'تكرار هدر لنفس الصنف والسبب', 'Repeated waste', 'warning', NULL),
      ('receiving_reject_high', 'نسبة رفض استلام مرتفعة', 'High receiving rejection', 'warning', NULL),
      ('batch_hold', 'حجز دفعة', 'Batch hold', 'warning', NULL),
      ('batch_recall', 'استدعاء دفعة', 'Batch recall', 'critical', 15),
      ('complaint_critical', 'شكوى جودة حرجة', 'Critical quality complaint', 'critical', 15),
      ('complaint_pattern', 'نمط شكاوى متكرر', 'Recurring complaint pattern', 'warning', NULL),
      ('compliance_low', 'التزام منخفض بالوصفة', 'Low recipe compliance', 'warning', NULL),
      ('variance_review', 'انحراف يحتاج مراجعة', 'Variance needs review', 'warning', NULL),
      ('staff_meal_pending', 'وجبة/ضيافة بانتظار الاعتماد', 'Staff meal awaiting approval', 'info', NULL),
      ('supplier_poor', 'أداء مورّد ضعيف', 'Poor supplier performance', 'warning', NULL);

    CREATE TABLE ${APP}.qlt_alert_instances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      event_type varchar(40) NOT NULL,
      severity varchar(10) NOT NULL,
      title varchar(200) NOT NULL,
      message text NULL,
      entity_type varchar(40) NULL,
      entity_id uuid NULL,
      dedupe_key varchar(120) NULL,
      status varchar(20) NOT NULL DEFAULT 'open',
      escalation_level smallint NOT NULL DEFAULT 0,
      escalated_at timestamptz NULL,
      next_escalation_at timestamptz NULL,
      acknowledged_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      acknowledged_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_alert_sev CHECK (severity IN ('info','warning','critical')),
      CONSTRAINT ck_qlt_alert_status CHECK (status IN ('open','acknowledged'))
    );
    CREATE INDEX ix_qlt_alert_open ON ${APP}.qlt_alert_instances (status, severity, created_at);
    CREATE INDEX ix_qlt_alert_escalation ON ${APP}.qlt_alert_instances (next_escalation_at)
      WHERE status = 'open' AND escalated_at IS NULL;
    CREATE UNIQUE INDEX ux_qlt_alert_dedupe ON ${APP}.qlt_alert_instances (dedupe_key)
      WHERE dedupe_key IS NOT NULL AND status = 'open';

    /* ---------------- HACCP ---------------- */
    CREATE TABLE ${APP}.qlt_haccp_templates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      name varchar(150) NOT NULL,
      interval_minutes integer NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_qlt_haccp_templates_interval CHECK (interval_minutes BETWEEN 5 AND 10080)
    );
    CREATE UNIQUE INDEX ux_qlt_haccp_templates_name ON ${APP}.qlt_haccp_templates (branch_id, lower(name));

    CREATE TABLE ${APP}.qlt_control_points (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      template_id uuid NULL REFERENCES ${APP}.qlt_haccp_templates(id) ON DELETE SET NULL,
      code varchar(30) NOT NULL,
      name varchar(150) NOT NULL,
      kind varchar(20) NOT NULL,
      min_temp numeric(6,2) NULL,
      max_temp numeric(6,2) NULL,
      interval_minutes integer NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_qlt_control_points_kind CHECK (
        kind IN ('fridge','freezer','oven','chiller','hot_hold','other')
      ),
      CONSTRAINT ck_qlt_control_points_limits CHECK (
        (min_temp IS NOT NULL OR max_temp IS NOT NULL)
        AND (min_temp IS NULL OR max_temp IS NULL OR min_temp < max_temp)
      ),
      CONSTRAINT ck_qlt_control_points_interval CHECK (
        interval_minutes IS NULL OR interval_minutes BETWEEN 5 AND 10080
      )
    );
    CREATE UNIQUE INDEX ux_qlt_control_points_code ON ${APP}.qlt_control_points (branch_id, lower(code));

    CREATE TABLE ${APP}.qlt_temperature_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      control_point_id uuid NOT NULL REFERENCES ${APP}.qlt_control_points(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      reading numeric(6,2) NOT NULL,
      status varchar(10) NOT NULL,
      source varchar(10) NOT NULL DEFAULT 'manual',
      notes varchar(500) NULL,
      corrects_log_id uuid NULL REFERENCES ${APP}.qlt_temperature_logs(id) ON DELETE RESTRICT,
      client_generated_id varchar(64) NULL,
      recorded_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      server_received_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_temp_status CHECK (status IN ('normal','breach')),
      CONSTRAINT ck_qlt_temp_source CHECK (source IN ('manual','sensor'))
    );
    CREATE UNIQUE INDEX ux_qlt_temp_client ON ${APP}.qlt_temperature_logs (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_qlt_temp_point_time ON ${APP}.qlt_temperature_logs (control_point_id, server_received_at DESC);
    CREATE INDEX ix_qlt_temp_branch_time ON ${APP}.qlt_temperature_logs (branch_id, server_received_at);
    CREATE FUNCTION ${APP}.qlt_temperature_logs_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'qlt_temperature_logs is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_qlt_temperature_logs_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.qlt_temperature_logs
      FOR EACH ROW EXECUTE FUNCTION ${APP}.qlt_temperature_logs_immutable();

    /* ---------------- batch holds / recall ---------------- */
    CREATE TABLE ${APP}.qlt_batch_holds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      batch_id uuid NOT NULL REFERENCES ${APP}.inv_batches(id) ON DELETE RESTRICT,
      kind varchar(10) NOT NULL DEFAULT 'hold',
      status varchar(10) NOT NULL DEFAULT 'active',
      reason varchar(500) NOT NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      escalated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      escalated_at timestamptz NULL,
      released_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      released_at timestamptz NULL,
      release_note varchar(500) NULL,
      self_released boolean NOT NULL DEFAULT false,
      closed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      closed_at timestamptz NULL,
      close_reason varchar(500) NULL,
      affected_orders_count integer NOT NULL DEFAULT 0,
      was_already_blocked boolean NOT NULL DEFAULT false,
      CONSTRAINT ck_qlt_holds_kind CHECK (kind IN ('hold','recall')),
      CONSTRAINT ck_qlt_holds_status CHECK (status IN ('active','released','closed'))
    );
    CREATE INDEX ix_qlt_holds_batch ON ${APP}.qlt_batch_holds (batch_id, status);
    CREATE UNIQUE INDEX ux_qlt_holds_one_active ON ${APP}.qlt_batch_holds (batch_id) WHERE status = 'active';

    CREATE TABLE ${APP}.qlt_recall_affected (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      hold_id uuid NOT NULL REFERENCES ${APP}.qlt_batch_holds(id) ON DELETE CASCADE,
      depth smallint NOT NULL DEFAULT 1,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      order_daily_no integer NOT NULL,
      line_id uuid NULL,
      item_name varchar(150) NULL,
      customer_id uuid NULL,
      qty numeric(18,4) NOT NULL DEFAULT 0
    );
    CREATE INDEX ix_qlt_recall_affected_hold ON ${APP}.qlt_recall_affected (hold_id);

    /* ---------------- complaints / staff meals ---------------- */
    CREATE TABLE ${APP}.qlt_staff_meal_limits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind varchar(20) NOT NULL,
      employee_id uuid NULL REFERENCES ${APP}.hr_employees(id) ON DELETE CASCADE,
      daily_max_count integer NOT NULL,
      monthly_max_value numeric(18,4) NOT NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_meal_limits_kind CHECK (kind IN ('staff_meal','hospitality','complimentary')),
      CONSTRAINT ck_qlt_meal_limits_vals CHECK (daily_max_count >= 0 AND monthly_max_value >= 0)
    );
    CREATE UNIQUE INDEX ux_qlt_meal_limits
      ON ${APP}.qlt_staff_meal_limits (kind, COALESCE(employee_id, '00000000-0000-0000-0000-000000000000'::uuid));
    INSERT INTO ${APP}.qlt_staff_meal_limits (kind, daily_max_count, monthly_max_value) VALUES
      ('staff_meal', 1, 30.0000),
      ('hospitality', 10, 200.0000),
      ('complimentary', 5, 100.0000);

    CREATE TABLE ${APP}.qlt_complaints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      complaint_no integer GENERATED ALWAYS AS IDENTITY,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      kind varchar(10) NOT NULL DEFAULT 'complaint',
      order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      order_line_id uuid NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      menu_item_id uuid NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      category varchar(30) NOT NULL,
      severity varchar(10) NOT NULL,
      description text NOT NULL,
      status varchar(15) NOT NULL DEFAULT 'open',
      resolution_note text NULL,
      compensation_meal_id uuid NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      resolved_at timestamptz NULL,
      self_resolved boolean NOT NULL DEFAULT false,
      CONSTRAINT ck_qlt_complaints_kind CHECK (kind IN ('complaint','return')),
      CONSTRAINT ck_qlt_complaints_cat CHECK (
        category IN ('foreign_object','undercooked','cold','short_quantity','suspected_poisoning','other')
      ),
      CONSTRAINT ck_qlt_complaints_sev CHECK (severity IN ('info','warning','critical')),
      CONSTRAINT ck_qlt_complaints_status CHECK (status IN ('open','investigating','resolved'))
    );
    CREATE INDEX ix_qlt_complaints_branch ON ${APP}.qlt_complaints (branch_id, status, created_at);
    CREATE INDEX ix_qlt_complaints_item ON ${APP}.qlt_complaints (branch_id, menu_item_id, created_at);

    CREATE TABLE ${APP}.qlt_staff_meals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      kind varchar(20) NOT NULL,
      employee_id uuid NULL REFERENCES ${APP}.hr_employees(id) ON DELETE RESTRICT,
      order_id uuid NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      complaint_id uuid NULL REFERENCES ${APP}.qlt_complaints(id) ON DELETE RESTRICT,
      warehouse_id uuid NOT NULL REFERENCES ${APP}.warehouses(id) ON DELETE RESTRICT,
      item_id uuid NOT NULL REFERENCES ${APP}.inv_items(id) ON DELETE RESTRICT,
      qty numeric(18,4) NOT NULL,
      uom_id uuid NOT NULL REFERENCES ${APP}.uom_units(id) ON DELETE RESTRICT,
      estimated_cost numeric(18,4) NOT NULL,
      cost_value numeric(18,4) NULL,
      status varchar(20) NOT NULL,
      pending_reason varchar(20) NULL,
      notes varchar(500) NULL,
      client_generated_id varchar(64) NULL,
      movement_ids uuid[] NOT NULL DEFAULT '{}',
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_at timestamptz NULL,
      self_approved boolean NOT NULL DEFAULT false,
      rejected_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      rejected_at timestamptz NULL,
      reject_reason varchar(500) NULL,
      voided_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      voided_at timestamptz NULL,
      void_reason varchar(500) NULL,
      CONSTRAINT ck_qlt_meals_kind CHECK (kind IN ('staff_meal','hospitality','complimentary')),
      CONSTRAINT ck_qlt_meals_status CHECK (status IN ('pending_approval','approved','rejected','voided')),
      CONSTRAINT ck_qlt_meals_pending CHECK (pending_reason IS NULL OR pending_reason IN ('daily_limit','monthly_limit')),
      CONSTRAINT ck_qlt_meals_qty CHECK (qty > 0),
      CONSTRAINT ck_qlt_meals_staff CHECK (kind <> 'staff_meal' OR employee_id IS NOT NULL)
    );
    CREATE UNIQUE INDEX ux_qlt_meals_client ON ${APP}.qlt_staff_meals (client_generated_id)
      WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_qlt_meals_branch_date ON ${APP}.qlt_staff_meals (branch_id, business_date);
    CREATE INDEX ix_qlt_meals_employee ON ${APP}.qlt_staff_meals (employee_id, business_date);
    CREATE INDEX ix_qlt_meals_status ON ${APP}.qlt_staff_meals (status, branch_id);

    ALTER TABLE ${APP}.qlt_complaints
      ADD CONSTRAINT fk_qlt_complaints_meal FOREIGN KEY (compensation_meal_id)
      REFERENCES ${APP}.qlt_staff_meals(id) ON DELETE RESTRICT;

    /* ---------------- recipe compliance ---------------- */
    CREATE TABLE ${APP}.qlt_recipe_compliance_checks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      recipe_id uuid NOT NULL REFERENCES ${APP}.rcp_recipes(id) ON DELETE RESTRICT,
      recipe_version_id uuid NOT NULL REFERENCES ${APP}.rcp_recipe_versions(id) ON DELETE RESTRICT,
      cook_employee_id uuid NULL REFERENCES ${APP}.hr_employees(id) ON DELETE RESTRICT,
      check_type varchar(10) NOT NULL DEFAULT 'random',
      lines jsonb NOT NULL DEFAULT '[]'::jsonb,
      weight_score numeric(5,2) NULL,
      appearance_score numeric(5,2) NULL,
      steps_score numeric(5,2) NULL,
      score numeric(5,2) NOT NULL,
      notes varchar(500) NULL,
      checked_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      checked_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_compliance_type CHECK (check_type IN ('random','scheduled')),
      CONSTRAINT ck_qlt_compliance_score CHECK (score BETWEEN 0 AND 100)
    );
    CREATE INDEX ix_qlt_compliance_recipe ON ${APP}.qlt_recipe_compliance_checks (recipe_id, branch_id, checked_at);
    CREATE INDEX ix_qlt_compliance_version ON ${APP}.qlt_recipe_compliance_checks (recipe_version_id);

    /* ---------------- daily variance ---------------- */
    CREATE TABLE ${APP}.qlt_variance_runs (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      business_date date NOT NULL,
      open_orders integer NOT NULL DEFAULT 0,
      rows_count integer NOT NULL DEFAULT 0,
      needs_review_count integer NOT NULL DEFAULT 0,
      computed_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      computed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (branch_id, business_date)
    );
    CREATE TABLE ${APP}.qlt_variance_daily (
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      business_date date NOT NULL,
      item_id uuid NOT NULL REFERENCES ${APP}.inv_items(id) ON DELETE RESTRICT,
      theoretical_qty numeric(18,4) NOT NULL,
      actual_qty numeric(18,4) NOT NULL,
      variance_qty numeric(18,4) NOT NULL,
      variance_pct numeric(12,2) NULL,
      unit_cost numeric(18,4) NOT NULL,
      variance_value numeric(18,4) NOT NULL,
      documented_qty numeric(18,4) NOT NULL DEFAULT 0,
      unexplained_qty numeric(18,4) NOT NULL,
      unexplained_value numeric(18,4) NOT NULL,
      status varchar(15) NOT NULL,
      PRIMARY KEY (branch_id, business_date, item_id),
      CONSTRAINT ck_qlt_variance_status CHECK (status IN ('ok','needs_review'))
    );
    CREATE INDEX ix_qlt_variance_status ON ${APP}.qlt_variance_daily (branch_id, business_date, status);
  `);

  /*
   * The complaint number is an identity column: the runtime DB role needs
   * USAGE on its sequence (same loop as 20261103130000, qlt_ tables only).
   */
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT sn.nspname AS seq_schema, s.relname AS seq_name, tp.grantee AS grantee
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
           AND t.relname LIKE 'qlt\\_%'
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

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.qlt_complaints DROP CONSTRAINT IF EXISTS fk_qlt_complaints_meal;
    DROP TABLE IF EXISTS ${APP}.qlt_variance_daily;
    DROP TABLE IF EXISTS ${APP}.qlt_variance_runs;
    DROP TABLE IF EXISTS ${APP}.qlt_recipe_compliance_checks;
    DROP TABLE IF EXISTS ${APP}.qlt_staff_meals;
    DROP TABLE IF EXISTS ${APP}.qlt_complaints;
    DROP TABLE IF EXISTS ${APP}.qlt_staff_meal_limits;
    DROP TABLE IF EXISTS ${APP}.qlt_recall_affected;
    DROP TABLE IF EXISTS ${APP}.qlt_batch_holds;
    DROP TRIGGER IF EXISTS trg_qlt_temperature_logs_immutable ON ${APP}.qlt_temperature_logs;
    DROP TABLE IF EXISTS ${APP}.qlt_temperature_logs;
    DROP FUNCTION IF EXISTS ${APP}.qlt_temperature_logs_immutable();
    DROP TABLE IF EXISTS ${APP}.qlt_control_points;
    DROP TABLE IF EXISTS ${APP}.qlt_haccp_templates;
    DROP TABLE IF EXISTS ${APP}.qlt_alert_instances;
    DROP TABLE IF EXISTS ${APP}.qlt_alert_rules;
    DROP TABLE IF EXISTS ${APP}.qlt_segregation_rules;
    DROP TABLE IF EXISTS ${APP}.qlt_waste_logs;
    DROP TABLE IF EXISTS ${APP}.qlt_waste_policy;
    DROP TABLE IF EXISTS ${APP}.qlt_waste_reasons;
    DROP TABLE IF EXISTS ${APP}.qlt_audit_events;
    DROP TABLE IF EXISTS ${APP}.qlt_settings;
  `);
}

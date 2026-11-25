import type { Knex } from 'knex';

const APP = 'app';

/*
 * PRM — promotions engine, coupons and vouchers.
 *
 * One restaurant per database, so there is no tenant_id and no RLS. Each
 * version of a promotion is its own prm_promotions row (same code, version_no
 * + 1); usage counters and coupons follow the code, not the row, so a new
 * version carries on counting where the old one stopped.
 *
 * - prm_applications is the audit of what the engine did to an order. A row
 *   is "pending" while the order is still open (re-evaluated freely) and
 *   becomes "committed" at final posting, when the counters move. From then
 *   on it can never be changed or deleted: a cancellation is a new
 *   "reversal" row pointing at the original (BR-PRM-11, BR-PRM-25).
 * - prm_promotion_versions, prm_budget_ledger and prm_coupon_redemptions are
 *   append-only (triggers).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.prm_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      stacking_mode varchar(20) NOT NULL DEFAULT 'priority',
      vip_precedence varchar(20) NOT NULL DEFAULT 'canon',
      best_combo_cap integer NOT NULL DEFAULT 200,
      max_total_discount_percent numeric(7,4) NULL,
      max_total_discount_amount numeric(18,4) NULL,
      manual_discount_mode varchar(30) NOT NULL DEFAULT 'allow_with_approval',
      require_approval boolean NOT NULL DEFAULT true,
      finance_approval_threshold numeric(18,4) NOT NULL DEFAULT 1000,
      finance_approval_discount_percent numeric(7,4) NOT NULL DEFAULT 30,
      simulation_required_budget numeric(18,4) NOT NULL DEFAULT 5000,
      free_item_accounting varchar(20) NOT NULL DEFAULT 'sales_discount',
      free_item_tax_policy varchar(20) NOT NULL DEFAULT 'zero_rated_gift',
      coupon_reserve_minutes integer NOT NULL DEFAULT 10,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_prm_settings_single CHECK (id = 1),
      CONSTRAINT ck_prm_settings_mode CHECK (stacking_mode IN ('priority','best_for_customer')),
      CONSTRAINT ck_prm_settings_vip CHECK (vip_precedence IN ('canon','promotion_first')),
      CONSTRAINT ck_prm_settings_cap_pct CHECK (
        max_total_discount_percent IS NULL OR max_total_discount_percent BETWEEN 0 AND 100
      ),
      CONSTRAINT ck_prm_settings_cap_amt CHECK (
        max_total_discount_amount IS NULL OR max_total_discount_amount >= 0
      ),
      CONSTRAINT ck_prm_settings_manual CHECK (
        manual_discount_mode IN ('block_manual_when_promo','allow_with_approval','allow_free')
      ),
      CONSTRAINT ck_prm_settings_combo CHECK (best_combo_cap BETWEEN 1 AND 200),
      CONSTRAINT ck_prm_settings_free CHECK (free_item_accounting IN ('promotion_expense','sales_discount')),
      CONSTRAINT ck_prm_settings_tax CHECK (
        free_item_tax_policy IN ('zero_rated_gift','tax_on_cost','tax_on_full_price')
      )
    );
    INSERT INTO ${APP}.prm_settings (id) VALUES (1);

    CREATE TABLE ${APP}.prm_ruleset_state (
      id smallint PRIMARY KEY DEFAULT 1,
      version bigint NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_ruleset_single CHECK (id = 1)
    );
    INSERT INTO ${APP}.prm_ruleset_state (id) VALUES (1);

    CREATE TABLE ${APP}.prm_promotions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(60) NOT NULL,
      version_no integer NOT NULL DEFAULT 1,
      parent_promotion_id uuid NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      name_ar varchar(150) NOT NULL,
      name_en varchar(150) NULL,
      description text NULL,
      promo_type varchar(30) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'draft',
      priority smallint NOT NULL DEFAULT 100,
      exclusivity varchar(20) NOT NULL DEFAULT 'exclusive_global',
      stacking_group_code varchar(60) NULL,
      apply_on varchar(10) NOT NULL DEFAULT 'order',
      stack_basis varchar(15) NOT NULL DEFAULT 'post_discount',
      valid_from timestamptz NULL,
      valid_to timestamptz NULL,
      requires_coupon boolean NOT NULL DEFAULT false,
      all_channels boolean NOT NULL DEFAULT false,
      all_branches boolean NOT NULL DEFAULT false,
      params jsonb NOT NULL DEFAULT '{}'::jsonb,
      ruleset_version varchar(40) NULL,
      ruleset_snapshot jsonb NULL,
      pause_reason varchar(40) NULL,
      paused_at timestamptz NULL,
      reject_reason text NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      published_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      published_at timestamptz NULL,
      CONSTRAINT ux_prm_promotions_code_version UNIQUE (code, version_no),
      CONSTRAINT ck_prm_promotions_type CHECK (promo_type IN (
        'percentage_discount','fixed_amount_discount','fixed_price','bogo','cross_item',
        'second_item_discount','tiered_discount','free_gift','free_delivery',
        'loyalty_multiplier','coupon','bundle','combo'
      )),
      CONSTRAINT ck_prm_promotions_status CHECK (status IN (
        'draft','pending_approval','approved','rejected','scheduled','active','paused','expired','archived'
      )),
      CONSTRAINT ck_prm_promotions_excl CHECK (
        exclusivity IN ('stackable','exclusive_in_group','exclusive_global')
      ),
      CONSTRAINT ck_prm_promotions_apply CHECK (apply_on IN ('item','order')),
      CONSTRAINT ck_prm_promotions_basis CHECK (stack_basis IN ('original','post_discount')),
      CONSTRAINT ck_prm_promotions_period CHECK (
        valid_from IS NULL OR valid_to IS NULL OR valid_to > valid_from
      ),
      CONSTRAINT ck_prm_promotions_priority CHECK (priority BETWEEN 0 AND 10000),
      CONSTRAINT ck_prm_promotions_version CHECK (version_no >= 1)
    );
    CREATE INDEX ix_prm_promotions_status ON ${APP}.prm_promotions (status, valid_from, valid_to);
    CREATE INDEX ix_prm_promotions_code ON ${APP}.prm_promotions (code);
    CREATE UNIQUE INDEX ux_prm_promotions_live
      ON ${APP}.prm_promotions (code)
      WHERE status IN ('active','paused');

    CREATE TABLE ${APP}.prm_promotion_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      rule_priority smallint NOT NULL DEFAULT 1,
      label varchar(150) NULL,
      conditions jsonb NULL,
      benefits jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE INDEX ix_prm_rules_promotion ON ${APP}.prm_promotion_rules (promotion_id, rule_priority);

    CREATE TABLE ${APP}.prm_promotion_tiers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      tier_no smallint NOT NULL,
      min_amount numeric(18,4) NOT NULL,
      benefit_type varchar(30) NOT NULL,
      value_numeric numeric(18,4) NOT NULL DEFAULT 0,
      basis varchar(30) NOT NULL DEFAULT 'subtotal',
      CONSTRAINT ux_prm_tiers UNIQUE (promotion_id, tier_no),
      CONSTRAINT ck_prm_tiers_benefit CHECK (
        benefit_type IN ('percentage_discount','fixed_amount_discount','free_delivery')
      ),
      CONSTRAINT ck_prm_tiers_basis CHECK (basis IN ('subtotal','eligible_items_subtotal')),
      CONSTRAINT ck_prm_tiers_value CHECK (
        value_numeric >= 0 AND (benefit_type <> 'percentage_discount' OR value_numeric <= 100)
      ),
      CONSTRAINT ck_prm_tiers_min CHECK (min_amount >= 0)
    );

    CREATE TABLE ${APP}.prm_promotion_channels (
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      channel_code varchar(30) NOT NULL,
      PRIMARY KEY (promotion_id, channel_code)
    );

    CREATE TABLE ${APP}.prm_promotion_branches (
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      scope_mode varchar(10) NOT NULL DEFAULT 'include',
      PRIMARY KEY (promotion_id, branch_id),
      CONSTRAINT ck_prm_branches_mode CHECK (scope_mode IN ('include','exclude'))
    );

    CREATE TABLE ${APP}.prm_promotion_customer_scopes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      condition_type varchar(30) NOT NULL,
      value_json jsonb NOT NULL,
      CONSTRAINT ck_prm_customer_scope_type CHECK (condition_type IN (
        'customer_segment','is_first_order','loyalty_tier','has_birthday_within_days',
        'lifetime_spend_gte','specific_customer'
      ))
    );
    CREATE INDEX ix_prm_customer_scopes ON ${APP}.prm_promotion_customer_scopes (promotion_id);

    CREATE TABLE ${APP}.prm_promotion_time_windows (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      day_of_week smallint NOT NULL,
      start_time time NOT NULL,
      end_time time NOT NULL,
      CONSTRAINT ck_prm_windows_dow CHECK (day_of_week BETWEEN 0 AND 6)
    );
    CREATE INDEX ix_prm_windows ON ${APP}.prm_promotion_time_windows (promotion_id, day_of_week);

    CREATE TABLE ${APP}.prm_promotion_excluded_dates (
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      excluded_date date NOT NULL,
      reason varchar(200) NULL,
      PRIMARY KEY (promotion_id, excluded_date)
    );

    CREATE TABLE ${APP}.prm_promotion_limits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      limit_type varchar(40) NOT NULL,
      limit_value numeric(18,4) NOT NULL,
      CONSTRAINT ux_prm_limits UNIQUE (promotion_id, limit_type),
      CONSTRAINT ck_prm_limits_type CHECK (limit_type IN (
        'max_total_redemptions','max_redemptions_per_customer',
        'max_redemptions_per_customer_per_day','max_redemptions_per_day',
        'max_redemptions_per_branch','min_order_amount','max_order_amount',
        'min_items_count','budget_amount','max_total_discount_amount'
      )),
      CONSTRAINT ck_prm_limits_value CHECK (limit_value >= 0)
    );

    CREATE TABLE ${APP}.prm_promotion_conflicts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_code varchar(60) NOT NULL,
      conflicting_code varchar(60) NOT NULL,
      resolution varchar(25) NOT NULL DEFAULT 'block_both',
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_prm_conflicts UNIQUE (promotion_code, conflicting_code),
      CONSTRAINT ck_prm_conflicts_diff CHECK (promotion_code <> conflicting_code),
      CONSTRAINT ck_prm_conflicts_res CHECK (
        resolution IN ('block_both','prefer_first','prefer_higher_value')
      )
    );

    CREATE TABLE ${APP}.prm_promotion_slots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE CASCADE,
      slot_no smallint NOT NULL,
      name_ar varchar(100) NOT NULL,
      name_en varchar(100) NULL,
      required_qty smallint NOT NULL DEFAULT 1,
      is_mandatory boolean NOT NULL DEFAULT true,
      CONSTRAINT ux_prm_slots UNIQUE (promotion_id, slot_no),
      CONSTRAINT ck_prm_slots_qty CHECK (required_qty >= 1)
    );

    CREATE TABLE ${APP}.prm_promotion_slot_items (
      slot_id uuid NOT NULL REFERENCES ${APP}.prm_promotion_slots(id) ON DELETE CASCADE,
      menu_item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      upcharge numeric(18,4) NOT NULL DEFAULT 0,
      PRIMARY KEY (slot_id, menu_item_id),
      CONSTRAINT ck_prm_slot_items_upcharge CHECK (upcharge >= 0)
    );

    CREATE TABLE ${APP}.prm_promotion_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      version_no integer NOT NULL,
      definition_snapshot jsonb NOT NULL,
      checksum_sha256 varchar(64) NOT NULL,
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      rolled_back_from_version_id uuid NULL REFERENCES ${APP}.prm_promotion_versions(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_prm_versions UNIQUE (promotion_id, version_no)
    );

    CREATE TABLE ${APP}.prm_promotion_approvals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      approval_kind varchar(15) NOT NULL,
      approver_user_id uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      decision varchar(10) NOT NULL,
      comment text NULL,
      finance_justification_note text NULL,
      decided_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_approvals_kind CHECK (approval_kind IN ('operations','finance')),
      CONSTRAINT ck_prm_approvals_decision CHECK (decision IN ('approved','rejected'))
    );
    CREATE INDEX ix_prm_approvals ON ${APP}.prm_promotion_approvals (promotion_id, decided_at);

    CREATE TABLE ${APP}.prm_audit_events (
      id bigserial PRIMARY KEY,
      promotion_id uuid NULL,
      entity_type varchar(30) NOT NULL,
      event_type varchar(50) NOT NULL,
      before_value jsonb NULL,
      after_value jsonb NULL,
      actor_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_prm_audit_promotion ON ${APP}.prm_audit_events (promotion_id, created_at);

    CREATE TABLE ${APP}.prm_coupon_batches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      promotion_code varchar(60) NOT NULL,
      coupon_kind varchar(20) NOT NULL DEFAULT 'single_use',
      quantity integer NOT NULL,
      prefix varchar(20) NOT NULL DEFAULT '',
      code_length smallint NOT NULL DEFAULT 8,
      max_redemptions integer NULL,
      max_per_customer integer NULL,
      valid_from timestamptz NULL,
      valid_to timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_batches_qty CHECK (quantity BETWEEN 1 AND 100000),
      CONSTRAINT ck_prm_batches_kind CHECK (coupon_kind IN ('single_use','multi_use'))
    );

    CREATE TABLE ${APP}.prm_coupons (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(60) NOT NULL,
      promotion_code varchar(60) NOT NULL,
      coupon_kind varchar(20) NOT NULL DEFAULT 'single_use',
      status varchar(15) NOT NULL DEFAULT 'active',
      max_redemptions integer NULL,
      max_per_customer integer NULL,
      redemption_count integer NOT NULL DEFAULT 0,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      valid_from timestamptz NULL,
      valid_to timestamptz NULL,
      batch_id uuid NULL REFERENCES ${APP}.prm_coupon_batches(id) ON DELETE RESTRICT,
      reserved_order_id uuid NULL,
      reserved_until timestamptz NULL,
      disabled_reason text NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_prm_coupons_kind CHECK (
        coupon_kind IN ('single_use','multi_use','customer_specific')
      ),
      CONSTRAINT ck_prm_coupons_status CHECK (
        status IN ('active','disabled','exhausted','expired')
      ),
      CONSTRAINT ck_prm_coupons_count CHECK (
        redemption_count >= 0
        AND (max_redemptions IS NULL OR redemption_count <= max_redemptions)
      ),
      CONSTRAINT ck_prm_coupons_max CHECK (
        (max_redemptions IS NULL OR max_redemptions >= 1)
        AND (max_per_customer IS NULL OR max_per_customer >= 1)
      ),
      CONSTRAINT ck_prm_coupons_period CHECK (
        valid_from IS NULL OR valid_to IS NULL OR valid_to > valid_from
      ),
      CONSTRAINT ck_prm_coupons_specific CHECK (
        coupon_kind <> 'customer_specific' OR customer_id IS NOT NULL
      )
    );
    CREATE UNIQUE INDEX ux_prm_coupons_code ON ${APP}.prm_coupons (upper(code));
    CREATE INDEX ix_prm_coupons_promotion ON ${APP}.prm_coupons (promotion_code, status);
    CREATE INDEX ix_prm_coupons_batch ON ${APP}.prm_coupons (batch_id);

    CREATE TABLE ${APP}.prm_coupon_redemptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      coupon_id uuid NOT NULL REFERENCES ${APP}.prm_coupons(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      client_generated_id varchar(100) NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'redeemed',
      redeemed_by uuid NULL,
      redeemed_at timestamptz NOT NULL DEFAULT now(),
      reversed_at timestamptz NULL,
      reverse_reason text NULL,
      CONSTRAINT ux_prm_redemptions_order UNIQUE (coupon_id, order_id),
      CONSTRAINT ux_prm_redemptions_key UNIQUE (client_generated_id),
      CONSTRAINT ck_prm_redemptions_status CHECK (status IN ('redeemed','reversed'))
    );
    CREATE INDEX ix_prm_redemptions_customer ON ${APP}.prm_coupon_redemptions (coupon_id, customer_id);

    CREATE TABLE ${APP}.prm_usage_counters (
      promotion_code varchar(60) NOT NULL,
      scope_key varchar(120) NOT NULL,
      used_count integer NOT NULL DEFAULT 0,
      used_amount numeric(18,4) NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (promotion_code, scope_key),
      CONSTRAINT ck_prm_counters CHECK (used_count >= 0 AND used_amount >= 0)
    );

    CREATE TABLE ${APP}.prm_budget_ledger (
      id bigserial PRIMARY KEY,
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      promotion_code varchar(60) NOT NULL,
      application_id uuid NULL,
      delta_amount numeric(18,4) NOT NULL,
      reason varchar(30) NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_ledger_reason CHECK (reason IN ('commit','reverse'))
    );
    CREATE INDEX ix_prm_ledger ON ${APP}.prm_budget_ledger (promotion_code, created_at);

    CREATE TABLE ${APP}.prm_applications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      promotion_code varchar(60) NOT NULL,
      version_no integer NOT NULL,
      promo_type varchar(30) NOT NULL,
      ruleset_version varchar(40) NULL,
      status varchar(10) NOT NULL DEFAULT 'pending',
      total_discount numeric(18,4) NOT NULL,
      delivery_fee_discount numeric(18,4) NOT NULL DEFAULT 0,
      free_item_value numeric(18,4) NOT NULL DEFAULT 0,
      capped_amount numeric(18,4) NOT NULL DEFAULT 0,
      applied_tier_no smallint NULL,
      channel_code varchar(30) NULL,
      customer_id uuid NULL REFERENCES ${APP}.crm_customers(id) ON DELETE RESTRICT,
      coupon_id uuid NULL REFERENCES ${APP}.prm_coupons(id) ON DELETE RESTRICT,
      order_gross numeric(18,4) NOT NULL DEFAULT 0,
      customer_snapshot_json jsonb NULL,
      decision_trace_json jsonb NULL,
      detail_json jsonb NULL,
      applied_manually boolean NOT NULL DEFAULT false,
      override_reason text NULL,
      applied_offline boolean NOT NULL DEFAULT false,
      client_generated_id varchar(100) NULL,
      reversal_of_application_id uuid NULL REFERENCES ${APP}.prm_applications(id),
      applied_by uuid NULL,
      evaluated_at timestamptz NOT NULL DEFAULT now(),
      committed_at timestamptz NULL,
      reversed_at timestamptz NULL,
      reversed_by uuid NULL,
      reverse_reason text NULL,
      business_date date NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_applications_status CHECK (
        status IN ('pending','committed','reversed','reversal')
      ),
      CONSTRAINT ck_prm_applications_manual CHECK (
        applied_manually = false OR (override_reason IS NOT NULL AND length(override_reason) >= 10)
      )
    );
    CREATE UNIQUE INDEX ux_prm_applications_client
      ON ${APP}.prm_applications (client_generated_id) WHERE client_generated_id IS NOT NULL;
    CREATE INDEX ix_prm_applications_order ON ${APP}.prm_applications (order_id, status);
    CREATE INDEX ix_prm_applications_promo ON ${APP}.prm_applications (promotion_code, business_date);
    CREATE INDEX ix_prm_applications_branch ON ${APP}.prm_applications (branch_id, business_date);
    CREATE INDEX ix_prm_applications_customer ON ${APP}.prm_applications (customer_id);

    CREATE TABLE ${APP}.prm_application_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      application_id uuid NOT NULL REFERENCES ${APP}.prm_applications(id) ON DELETE CASCADE,
      order_line_id uuid NULL,
      line_key varchar(80) NOT NULL,
      line_no integer NOT NULL,
      unit_index smallint NULL,
      discount_amount numeric(18,4) NOT NULL,
      matched_role varchar(15) NOT NULL DEFAULT 'discount',
      is_free_item boolean NOT NULL DEFAULT false
    );
    CREATE INDEX ix_prm_application_lines ON ${APP}.prm_application_lines (application_id);
    CREATE INDEX ix_prm_application_lines_order_line ON ${APP}.prm_application_lines (order_line_id);

    CREATE TABLE ${APP}.prm_margin_policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope_type varchar(10) NOT NULL,
      scope_ref_id uuid NULL,
      min_margin_percent numeric(7,4) NOT NULL,
      breach_action varchar(20) NOT NULL DEFAULT 'warn',
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_margin_scope CHECK (scope_type IN ('tenant','category','item')),
      CONSTRAINT ck_prm_margin_ref CHECK (
        (scope_type = 'tenant' AND scope_ref_id IS NULL)
        OR (scope_type <> 'tenant' AND scope_ref_id IS NOT NULL)
      ),
      CONSTRAINT ck_prm_margin_action CHECK (breach_action IN ('block','warn','require_approval')),
      CONSTRAINT ck_prm_margin_pct CHECK (min_margin_percent BETWEEN 0 AND 100)
    );
    CREATE UNIQUE INDEX ux_prm_margin_scope
      ON ${APP}.prm_margin_policies (
        scope_type, COALESCE(scope_ref_id, '00000000-0000-0000-0000-000000000000'::uuid)
      );

    CREATE TABLE ${APP}.prm_margin_breaches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NULL,
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      menu_item_id uuid NULL,
      expected_margin numeric(9,4) NOT NULL,
      min_margin_percent numeric(7,4) NOT NULL,
      breach_action varchar(20) NOT NULL,
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_prm_margin_breaches ON ${APP}.prm_margin_breaches (created_at);

    CREATE TABLE ${APP}.prm_simulations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      window_from date NOT NULL,
      window_to date NOT NULL,
      branch_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
      channels jsonb NOT NULL DEFAULT '[]'::jsonb,
      status varchar(12) NOT NULL DEFAULT 'queued',
      progress_pct smallint NOT NULL DEFAULT 0,
      engine_version varchar(20) NOT NULL,
      orders_scanned integer NULL,
      eligible_orders_count integer NULL,
      coverage_pct numeric(7,4) NULL,
      estimated_discount_total numeric(18,4) NULL,
      margin_impact_amount numeric(18,4) NULL,
      result_json jsonb NULL,
      error_message text NULL,
      requested_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz NULL,
      CONSTRAINT ck_prm_sim_status CHECK (
        status IN ('queued','running','completed','failed','cancelled')
      ),
      CONSTRAINT ck_prm_sim_window CHECK (window_to >= window_from)
    );
    CREATE INDEX ix_prm_simulations ON ${APP}.prm_simulations (promotion_id, created_at);

    CREATE TABLE ${APP}.prm_offline_variances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      promotion_id uuid NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      variance_type varchar(30) NOT NULL,
      expected_discount numeric(18,4) NOT NULL,
      applied_discount numeric(18,4) NOT NULL,
      delta_amount numeric(18,4) NOT NULL,
      review_status varchar(15) NOT NULL DEFAULT 'pending_review',
      reviewed_by uuid NULL,
      reviewed_at timestamptz NULL,
      review_note text NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_variance_type CHECK (variance_type IN (
        'budget_exhausted','promotion_paused','promotion_expired',
        'eligibility_mismatch','amount_mismatch','clock_skew'
      )),
      CONSTRAINT ck_prm_variance_status CHECK (
        review_status IN ('pending_review','accepted','disputed')
      )
    );
    CREATE INDEX ix_prm_variances ON ${APP}.prm_offline_variances (review_status, created_at);

    CREATE TABLE ${APP}.prm_exception_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      promotion_id uuid NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      request_type varchar(25) NOT NULL,
      requested_value_json jsonb NOT NULL DEFAULT '{}'::jsonb,
      reason text NOT NULL,
      status varchar(15) NOT NULL DEFAULT 'pending_review',
      requested_by uuid NOT NULL,
      decided_by uuid NULL,
      decided_at timestamptz NULL,
      decision_comment text NULL,
      resulting_promotion_id uuid NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_prm_exception_type CHECK (
        request_type IN ('extend_window','extra_local_discount','new_local_promotion')
      ),
      CONSTRAINT ck_prm_exception_status CHECK (
        status IN ('pending_review','approved','rejected')
      ),
      CONSTRAINT ck_prm_exception_reason CHECK (length(reason) >= 20)
    );
    CREATE UNIQUE INDEX ux_prm_exception_pending
      ON ${APP}.prm_exception_requests (
        branch_id, COALESCE(promotion_id, '00000000-0000-0000-0000-000000000000'::uuid), request_type
      )
      WHERE status = 'pending_review';

    CREATE TABLE ${APP}.prm_alerts (
      id bigserial PRIMARY KEY,
      promotion_id uuid NULL,
      promotion_code varchar(60) NULL,
      branch_id uuid NULL,
      alert_type varchar(30) NOT NULL,
      message text NOT NULL,
      acknowledged_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_prm_alerts ON ${APP}.prm_alerts (acknowledged_at, created_at);

    CREATE FUNCTION ${APP}.prm_append_only() RETURNS trigger AS $fn$
    BEGIN
      RAISE EXCEPTION 'PRM_RECORD_IMMUTABLE: % on % is not allowed', TG_OP, TG_TABLE_NAME;
    END;
    $fn$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_prm_versions_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.prm_promotion_versions
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_append_only();
    CREATE TRIGGER trg_prm_ledger_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.prm_budget_ledger
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_append_only();
    CREATE TRIGGER trg_prm_audit_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.prm_audit_events
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_append_only();
    CREATE TRIGGER trg_prm_margin_breaches_immutable
      BEFORE DELETE ON ${APP}.prm_margin_breaches
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_append_only();

    CREATE FUNCTION ${APP}.prm_redemptions_guard() RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'PRM_RECORD_IMMUTABLE: DELETE on prm_coupon_redemptions is not allowed';
      END IF;
      IF NEW.coupon_id IS DISTINCT FROM OLD.coupon_id
         OR NEW.order_id IS DISTINCT FROM OLD.order_id
         OR NEW.client_generated_id IS DISTINCT FROM OLD.client_generated_id
         OR NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at THEN
        RAISE EXCEPTION 'PRM_RECORD_IMMUTABLE: a redemption can only be marked reversed';
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_prm_redemptions_guard
      BEFORE UPDATE OR DELETE ON ${APP}.prm_coupon_redemptions
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_redemptions_guard();

    CREATE FUNCTION ${APP}.prm_applications_guard() RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'pending' THEN
          RAISE EXCEPTION 'PRM_APPLICATION_IMMUTABLE: a committed application cannot be deleted';
        END IF;
        RETURN OLD;
      END IF;
      IF OLD.status = 'pending' THEN
        RETURN NEW;
      END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id
         OR NEW.promotion_id IS DISTINCT FROM OLD.promotion_id
         OR NEW.total_discount IS DISTINCT FROM OLD.total_discount
         OR NEW.delivery_fee_discount IS DISTINCT FROM OLD.delivery_fee_discount
         OR NEW.detail_json IS DISTINCT FROM OLD.detail_json
         OR NEW.decision_trace_json IS DISTINCT FROM OLD.decision_trace_json
         OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
         OR NEW.committed_at IS DISTINCT FROM OLD.committed_at THEN
        RAISE EXCEPTION 'PRM_APPLICATION_IMMUTABLE: a committed application cannot be changed';
      END IF;
      IF NOT (
        NEW.status = OLD.status
        OR (OLD.status = 'committed' AND NEW.status = 'reversed')
      ) THEN
        RAISE EXCEPTION 'PRM_APPLICATION_IMMUTABLE: illegal status change % -> %', OLD.status, NEW.status;
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_prm_applications_guard
      BEFORE UPDATE OR DELETE ON ${APP}.prm_applications
      FOR EACH ROW EXECUTE FUNCTION ${APP}.prm_applications_guard();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_prm_applications_guard ON ${APP}.prm_applications;
    DROP TRIGGER IF EXISTS trg_prm_redemptions_guard ON ${APP}.prm_coupon_redemptions;
    DROP TRIGGER IF EXISTS trg_prm_margin_breaches_immutable ON ${APP}.prm_margin_breaches;
    DROP TRIGGER IF EXISTS trg_prm_audit_immutable ON ${APP}.prm_audit_events;
    DROP TRIGGER IF EXISTS trg_prm_ledger_immutable ON ${APP}.prm_budget_ledger;
    DROP TRIGGER IF EXISTS trg_prm_versions_immutable ON ${APP}.prm_promotion_versions;
    DROP TABLE IF EXISTS ${APP}.prm_alerts;
    DROP TABLE IF EXISTS ${APP}.prm_exception_requests;
    DROP TABLE IF EXISTS ${APP}.prm_offline_variances;
    DROP TABLE IF EXISTS ${APP}.prm_simulations;
    DROP TABLE IF EXISTS ${APP}.prm_margin_breaches;
    DROP TABLE IF EXISTS ${APP}.prm_margin_policies;
    DROP TABLE IF EXISTS ${APP}.prm_application_lines;
    DROP TABLE IF EXISTS ${APP}.prm_applications;
    DROP TABLE IF EXISTS ${APP}.prm_budget_ledger;
    DROP TABLE IF EXISTS ${APP}.prm_usage_counters;
    DROP TABLE IF EXISTS ${APP}.prm_coupon_redemptions;
    DROP TABLE IF EXISTS ${APP}.prm_coupons;
    DROP TABLE IF EXISTS ${APP}.prm_coupon_batches;
    DROP TABLE IF EXISTS ${APP}.prm_audit_events;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_approvals;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_versions;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_slot_items;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_slots;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_conflicts;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_limits;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_excluded_dates;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_time_windows;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_customer_scopes;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_branches;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_channels;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_tiers;
    DROP TABLE IF EXISTS ${APP}.prm_promotion_rules;
    DROP TABLE IF EXISTS ${APP}.prm_promotions;
    DROP TABLE IF EXISTS ${APP}.prm_ruleset_state;
    DROP TABLE IF EXISTS ${APP}.prm_settings;
    DROP FUNCTION IF EXISTS ${APP}.prm_applications_guard();
    DROP FUNCTION IF EXISTS ${APP}.prm_redemptions_guard();
    DROP FUNCTION IF EXISTS ${APP}.prm_append_only();
  `);
}

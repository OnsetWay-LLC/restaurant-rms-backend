import type { Knex } from 'knex';

const APP = 'app';

/*
 * N7_ACC (wave 3): accounting leftovers.
 *
 * - Fixed assets (FR-ACC-023): categories (carry the four accounts),
 *   assets, monthly depreciation schedule, depreciation runs, disposals
 *   (two-person approval), an event log and one settings row.
 * - Configurable posting rules (FR-ACC-005), layered over the fixed
 *   account mappings (acc_account_mappings is NOT touched).
 * - Cost centres: acc_cost_centers (created here IF NOT EXISTS; N6_ORG
 *   may later own the master data), defaults per account, and a side table
 *   acc_line_dimensions that tags journal lines. Posted lines are immutable
 *   (trigger), so the tags live in their own table and never update
 *   acc_journal_lines.
 *
 * No sequences (numbers use an advisory lock like JE numbers), so no
 * sequence grants are needed. All new tables are data (part of the backup).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS ${APP}.acc_cost_centers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      parent_id uuid NULL REFERENCES ${APP}.acc_cost_centers(id) ON DELETE RESTRICT,
      code varchar(40) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200),
      level_no smallint NOT NULL DEFAULT 1,
      status varchar(10) NOT NULL DEFAULT 'active',
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_acc_cost_centers_status CHECK (status IN ('active', 'inactive'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_acc_cost_centers_code
      ON ${APP}.acc_cost_centers (lower(code));
    CREATE INDEX IF NOT EXISTS ix_acc_cost_centers_parent
      ON ${APP}.acc_cost_centers (parent_id);
    CREATE INDEX IF NOT EXISTS ix_acc_cost_centers_branch
      ON ${APP}.acc_cost_centers (branch_id);

    CREATE TABLE ${APP}.acc_cost_center_defaults (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE CASCADE,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      cost_center_id uuid NOT NULL REFERENCES ${APP}.acc_cost_centers(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid
    );
    CREATE UNIQUE INDEX ux_acc_cc_defaults_scope
      ON ${APP}.acc_cost_center_defaults
      (account_id, (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)));

    CREATE TABLE ${APP}.acc_line_dimensions (
      line_id uuid PRIMARY KEY REFERENCES ${APP}.acc_journal_lines(id) ON DELETE CASCADE,
      entry_id uuid NOT NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE CASCADE,
      cost_center_id uuid NULL REFERENCES ${APP}.acc_cost_centers(id) ON DELETE RESTRICT,
      dimension_1 varchar(60),
      dimension_2 varchar(60),
      project_code varchar(60),
      source varchar(12) NOT NULL DEFAULT 'manual',
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid,
      CONSTRAINT ck_acc_line_dim_source CHECK (source IN ('manual', 'default', 'asset', 'api'))
    );
    CREATE INDEX ix_acc_line_dim_entry ON ${APP}.acc_line_dimensions (entry_id);
    CREATE INDEX ix_acc_line_dim_cc ON ${APP}.acc_line_dimensions (cost_center_id);

    CREATE TABLE ${APP}.acc_line_dimension_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      line_id uuid NOT NULL,
      entry_id uuid NOT NULL,
      old_cost_center_id uuid,
      new_cost_center_id uuid,
      source varchar(12) NOT NULL,
      changed_by uuid,
      changed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_acc_line_dim_log_entry ON ${APP}.acc_line_dimension_log (entry_id);

    CREATE TABLE ${APP}.acc_fa_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      depreciation_job_enabled boolean NOT NULL DEFAULT true,
      detail_policy varchar(12) NOT NULL DEFAULT 'per_branch',
      job_day smallint NOT NULL DEFAULT 1,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_acc_fa_settings_one CHECK (id = 1),
      CONSTRAINT ck_acc_fa_settings_policy CHECK (detail_policy IN ('per_branch', 'per_asset')),
      CONSTRAINT ck_acc_fa_settings_day CHECK (job_day BETWEEN 1 AND 28)
    );
    INSERT INTO ${APP}.acc_fa_settings (id) VALUES (1);

    CREATE TABLE ${APP}.acc_fa_categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      book_branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      code varchar(40) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200),
      default_method varchar(20) NOT NULL DEFAULT 'straight_line',
      default_life_months integer NOT NULL DEFAULT 60,
      asset_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      accumulated_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      expense_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      gain_loss_account_id uuid NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_acc_fa_cat_method CHECK (default_method IN ('straight_line', 'declining_balance')),
      CONSTRAINT ck_acc_fa_cat_life CHECK (default_life_months BETWEEN 1 AND 1200),
      CONSTRAINT uq_acc_fa_cat_code UNIQUE (book_branch_id, code)
    );

    CREATE TABLE ${APP}.acc_fixed_assets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      asset_number varchar(20) NOT NULL UNIQUE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      category_id uuid NOT NULL REFERENCES ${APP}.acc_fa_categories(id) ON DELETE RESTRICT,
      name varchar(200) NOT NULL,
      description text,
      serial_no varchar(100),
      reference varchar(100),
      acquisition_date date NOT NULL,
      in_service_date date NOT NULL,
      acquisition_cost numeric(18,4) NOT NULL,
      salvage_value numeric(18,4) NOT NULL DEFAULT 0,
      useful_life_months integer NOT NULL,
      depreciation_method varchar(20) NOT NULL DEFAULT 'straight_line',
      declining_factor numeric(6,3) NOT NULL DEFAULT 2,
      accumulated_depreciation numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL DEFAULT 'active',
      cost_center_id uuid NULL REFERENCES ${APP}.acc_cost_centers(id) ON DELETE RESTRICT,
      acquisition_entry_id uuid NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE RESTRICT,
      disposed_at date,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_acc_fa_cost CHECK (acquisition_cost > 0),
      CONSTRAINT ck_acc_fa_salvage CHECK (salvage_value >= 0 AND salvage_value < acquisition_cost),
      CONSTRAINT ck_acc_fa_life CHECK (useful_life_months BETWEEN 1 AND 1200),
      CONSTRAINT ck_acc_fa_method CHECK (depreciation_method IN ('straight_line', 'declining_balance')),
      CONSTRAINT ck_acc_fa_factor CHECK (declining_factor > 0 AND declining_factor <= 5),
      CONSTRAINT ck_acc_fa_status CHECK (status IN ('active', 'fully_depreciated', 'disposal_pending', 'disposed'))
    );
    CREATE INDEX ix_acc_fa_branch ON ${APP}.acc_fixed_assets (branch_id, status);
    CREATE INDEX ix_acc_fa_category ON ${APP}.acc_fixed_assets (category_id);

    CREATE TABLE ${APP}.acc_fa_depreciation_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      period_month date NOT NULL,
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE SET NULL,
      status varchar(12) NOT NULL DEFAULT 'running',
      triggered_by varchar(10) NOT NULL DEFAULT 'manual',
      assets_count integer NOT NULL DEFAULT 0,
      entries_count integer NOT NULL DEFAULT 0,
      total_amount numeric(18,4) NOT NULL DEFAULT 0,
      errors jsonb NOT NULL DEFAULT '[]'::jsonb,
      run_by uuid,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      CONSTRAINT ck_acc_fa_run_status CHECK (status IN ('running', 'completed', 'partial', 'failed')),
      CONSTRAINT ck_acc_fa_run_trigger CHECK (triggered_by IN ('manual', 'job'))
    );
    CREATE INDEX ix_acc_fa_runs_month ON ${APP}.acc_fa_depreciation_runs (period_month DESC);

    CREATE TABLE ${APP}.acc_fa_depreciation_schedule (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      asset_id uuid NOT NULL REFERENCES ${APP}.acc_fixed_assets(id) ON DELETE CASCADE,
      period_month date NOT NULL,
      seq integer NOT NULL,
      amount numeric(18,4) NOT NULL,
      accumulated_after numeric(18,4) NOT NULL,
      book_value_after numeric(18,4) NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'planned',
      journal_entry_id uuid NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE RESTRICT,
      run_id uuid NULL REFERENCES ${APP}.acc_fa_depreciation_runs(id) ON DELETE SET NULL,
      posted_at timestamptz,
      CONSTRAINT ck_acc_fa_sched_status CHECK (status IN ('planned', 'posted', 'cancelled')),
      CONSTRAINT ck_acc_fa_sched_amount CHECK (amount >= 0)
    );
    CREATE UNIQUE INDEX ux_acc_fa_sched_active
      ON ${APP}.acc_fa_depreciation_schedule (asset_id, period_month)
      WHERE status <> 'cancelled';
    CREATE INDEX ix_acc_fa_sched_due
      ON ${APP}.acc_fa_depreciation_schedule (period_month, status);

    CREATE TABLE ${APP}.acc_fa_disposals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      asset_id uuid NOT NULL REFERENCES ${APP}.acc_fixed_assets(id) ON DELETE RESTRICT,
      status varchar(10) NOT NULL DEFAULT 'pending',
      previous_status varchar(20) NOT NULL,
      disposal_date date NOT NULL,
      proceeds numeric(18,4) NOT NULL DEFAULT 0,
      proceeds_account_id uuid NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      reason varchar(500),
      requested_by uuid,
      requested_at timestamptz NOT NULL DEFAULT now(),
      decided_by uuid,
      decided_at timestamptz,
      decision_note varchar(500),
      book_value numeric(18,4),
      gain_loss numeric(18,4),
      journal_entry_id uuid NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE RESTRICT,
      CONSTRAINT ck_acc_fa_disp_status CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      CONSTRAINT ck_acc_fa_disp_proceeds CHECK (proceeds >= 0)
    );
    CREATE UNIQUE INDEX ux_acc_fa_disp_pending
      ON ${APP}.acc_fa_disposals (asset_id) WHERE status = 'pending';

    CREATE TABLE ${APP}.acc_fa_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      asset_id uuid NOT NULL REFERENCES ${APP}.acc_fixed_assets(id) ON DELETE CASCADE,
      event_type varchar(30) NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      journal_entry_id uuid,
      actor_user_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_acc_fa_events_asset ON ${APP}.acc_fa_events (asset_id, created_at);

    CREATE TABLE ${APP}.acc_posting_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      book_branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      event_key varchar(80) NOT NULL,
      name varchar(200) NOT NULL,
      description text,
      condition_json jsonb NOT NULL DEFAULT '{}'::jsonb,
      composite_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
      debit_lines jsonb NOT NULL,
      credit_lines jsonb NOT NULL,
      is_active boolean NOT NULL DEFAULT false,
      activated_at timestamptz,
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      updated_by uuid
    );
    CREATE INDEX ix_acc_posting_rules_event
      ON ${APP}.acc_posting_rules (event_key, is_active);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.acc_posting_rules;
    DROP TABLE IF EXISTS ${APP}.acc_fa_events;
    DROP TABLE IF EXISTS ${APP}.acc_fa_disposals;
    DROP TABLE IF EXISTS ${APP}.acc_fa_depreciation_schedule;
    DROP TABLE IF EXISTS ${APP}.acc_fa_depreciation_runs;
    DROP TABLE IF EXISTS ${APP}.acc_fixed_assets;
    DROP TABLE IF EXISTS ${APP}.acc_fa_categories;
    DROP TABLE IF EXISTS ${APP}.acc_fa_settings;
    DROP TABLE IF EXISTS ${APP}.acc_line_dimension_log;
    DROP TABLE IF EXISTS ${APP}.acc_line_dimensions;
    DROP TABLE IF EXISTS ${APP}.acc_cost_center_defaults;
    DROP TABLE IF EXISTS ${APP}.acc_cost_centers;
  `);
}

import type { Knex } from 'knex';

const APP = 'app';

/*
 * Wave W3_HR_SES (2026-11-04):
 *  - ADV: advance policy (FR-ADV-001/003), eligibility result + override on
 *    the request, "percent of salary" plan (FR-ADV-006), plan change log for
 *    reschedule / defer (FR-ADV-010/011).
 *  - HRM-018: tip / service charge distribution (settings, pools, shares).
 *  - ATT: carry-over policy per leave type + carry records (FR-ATT-022).
 *  - SES: operating periods (FR-SES-011/012/013), memo of offline writes
 *    refused by a closed period, e-payment settlement batches (FR-SES-014).
 *
 * No sequences are created (uuid keys), so no sequence grants are needed;
 * table privileges follow the schema defaults like every other table.
 */
export async function up(knex: Knex): Promise<void> {
  /* ------------------------------ ADV ------------------------------ */
  await knex.raw(`
    CREATE TABLE ${APP}.adv_policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      is_active boolean NOT NULL DEFAULT true,
      max_amount_type varchar(20) NOT NULL DEFAULT 'none',
      max_amount_value numeric(18,4) NULL,
      min_service_months smallint NOT NULL DEFAULT 0,
      max_concurrent smallint NOT NULL DEFAULT 1,
      max_installments smallint NOT NULL DEFAULT 12,
      max_percent_of_salary numeric(5,2) NOT NULL DEFAULT 30,
      percentage_base varchar(10) NOT NULL DEFAULT 'gross',
      min_net_salary numeric(18,4) NOT NULL DEFAULT 0,
      max_deferrals smallint NOT NULL DEFAULT 2,
      enforcement varchar(10) NOT NULL DEFAULT 'block',
      created_by uuid NULL,
      updated_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT chk_adv_policies_max_type
        CHECK (max_amount_type IN ('none', 'fixed', 'percent_of_salary')),
      CONSTRAINT chk_adv_policies_max_value
        CHECK ((max_amount_type = 'none') OR (max_amount_value IS NOT NULL AND max_amount_value > 0)),
      CONSTRAINT chk_adv_policies_base CHECK (percentage_base IN ('gross', 'net')),
      CONSTRAINT chk_adv_policies_enforcement CHECK (enforcement IN ('block', 'warn')),
      CONSTRAINT chk_adv_policies_limits CHECK (
        min_service_months >= 0 AND max_concurrent >= 1
        AND max_installments BETWEEN 1 AND 60
        AND max_percent_of_salary > 0 AND max_percent_of_salary <= 100
        AND min_net_salary >= 0 AND max_deferrals >= 0)
    );
    CREATE UNIQUE INDEX uq_adv_policies_scope ON ${APP}.adv_policies
      ((COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)));

    ALTER TABLE ${APP}.adv_advance_requests
      ADD COLUMN percent_of_salary numeric(5,2) NULL,
      ADD COLUMN percentage_base varchar(10) NULL,
      ADD COLUMN eligibility_status varchar(20) NULL,
      ADD COLUMN eligibility_reasons jsonb NULL,
      ADD COLUMN eligibility_override_reason varchar(500) NULL,
      ADD COLUMN eligibility_override_by uuid NULL,
      ADD COLUMN eligibility_override_at timestamptz NULL;

    ALTER TABLE ${APP}.adv_advance_requests DROP CONSTRAINT chk_adv_requests_plan;
    ALTER TABLE ${APP}.adv_advance_requests
      ADD CONSTRAINT chk_adv_requests_plan CHECK (plan_type IS NULL OR plan_type IN
        ('installments', 'single_payment', 'manual_cash', 'percent_salary')),
      ADD CONSTRAINT chk_adv_requests_percent CHECK (
        (plan_type = 'percent_salary') = (percent_of_salary IS NOT NULL)
        AND (percent_of_salary IS NULL OR (percent_of_salary > 0 AND percent_of_salary <= 100))),
      ADD CONSTRAINT chk_adv_requests_percent_base CHECK (
        percentage_base IS NULL OR percentage_base IN ('gross', 'net')),
      ADD CONSTRAINT chk_adv_requests_eligibility CHECK (
        eligibility_status IS NULL OR eligibility_status IN
          ('eligible', 'not_eligible', 'overridden', 'not_checked'));

    CREATE TABLE ${APP}.adv_plan_changes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      advance_id uuid NOT NULL REFERENCES ${APP}.adv_advance_requests(id) ON DELETE RESTRICT,
      line_id uuid NULL REFERENCES ${APP}.adv_repayment_lines(id) ON DELETE RESTRICT,
      change_type varchar(20) NOT NULL,
      old_value jsonb NULL,
      new_value jsonb NULL,
      reason varchar(500) NOT NULL,
      changed_by uuid NOT NULL,
      changed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_adv_plan_changes_type CHECK (change_type IN ('reschedule', 'defer'))
    );
    CREATE INDEX idx_adv_plan_changes_advance ON ${APP}.adv_plan_changes (advance_id, changed_at);
  `);

  /* ------------------------------ HRM tips -------------------------- */
  await knex.raw(`
    CREATE TABLE ${APP}.hr_tip_settings (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id) ON DELETE CASCADE,
      method varchar(20) NOT NULL DEFAULT 'by_hours_worked',
      include_service_charge boolean NOT NULL DEFAULT true,
      role_weights jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_hr_tip_settings_method
        CHECK (method IN ('equal', 'by_hours_worked', 'by_role_weight'))
    );

    CREATE TABLE ${APP}.hr_tip_pools (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      period_start date NOT NULL,
      period_end date NOT NULL,
      period_month date NOT NULL,
      method varchar(20) NOT NULL,
      include_service_charge boolean NOT NULL DEFAULT true,
      tips_total numeric(18,4) NOT NULL DEFAULT 0,
      service_charge_total numeric(18,4) NOT NULL DEFAULT 0,
      pool_total numeric(18,4) NOT NULL,
      employees_count integer NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL DEFAULT 'draft',
      notes varchar(500) NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      cancelled_by uuid NULL,
      cancelled_at timestamptz NULL,
      cancel_reason varchar(500) NULL,
      CONSTRAINT chk_hr_tip_pools_method
        CHECK (method IN ('equal', 'by_hours_worked', 'by_role_weight')),
      CONSTRAINT chk_hr_tip_pools_status CHECK (status IN ('draft', 'approved', 'cancelled')),
      CONSTRAINT chk_hr_tip_pools_range CHECK (period_end >= period_start),
      CONSTRAINT chk_hr_tip_pools_total CHECK (pool_total > 0 AND tips_total >= 0 AND service_charge_total >= 0)
    );
    CREATE INDEX idx_hr_tip_pools_branch ON ${APP}.hr_tip_pools (branch_id, period_start);
    CREATE INDEX idx_hr_tip_pools_month ON ${APP}.hr_tip_pools (period_month, status);

    CREATE TABLE ${APP}.hr_tip_pool_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      pool_id uuid NOT NULL REFERENCES ${APP}.hr_tip_pools(id) ON DELETE CASCADE,
      employee_id uuid NOT NULL REFERENCES ${APP}.hr_employees(id) ON DELETE RESTRICT,
      position_id uuid NULL,
      minutes integer NOT NULL DEFAULT 0,
      amount numeric(18,4) NOT NULL,
      payroll_run_id uuid NULL,
      applied_at timestamptz NULL,
      CONSTRAINT chk_hr_tip_alloc_amount CHECK (amount >= 0),
      CONSTRAINT uq_hr_tip_alloc_employee UNIQUE (pool_id, employee_id)
    );
    CREATE INDEX idx_hr_tip_alloc_employee ON ${APP}.hr_tip_pool_allocations (employee_id);
  `);

  /* ------------------------------ ATT carry-over -------------------- */
  await knex.raw(`
    ALTER TABLE ${APP}.att_leave_types
      ADD COLUMN carry_over_enabled boolean NOT NULL DEFAULT false,
      ADD COLUMN carry_over_max_days numeric(6,2) NULL,
      ADD COLUMN carry_over_expiry_months smallint NOT NULL DEFAULT 3,
      ADD CONSTRAINT chk_att_leave_types_carry CHECK (
        (carry_over_max_days IS NULL OR carry_over_max_days >= 0)
        AND carry_over_expiry_months BETWEEN 1 AND 24);

    CREATE TABLE ${APP}.att_leave_carry_overs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid NOT NULL REFERENCES ${APP}.hr_employees(id) ON DELETE RESTRICT,
      leave_type_id uuid NOT NULL REFERENCES ${APP}.att_leave_types(id) ON DELETE RESTRICT,
      year smallint NOT NULL,
      source_year smallint NOT NULL,
      carried_days numeric(6,2) NOT NULL,
      expires_on date NOT NULL,
      expired_days numeric(6,2) NOT NULL DEFAULT 0,
      expired_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_att_leave_carry_overs UNIQUE (employee_id, leave_type_id, year),
      CONSTRAINT chk_att_leave_carry_days CHECK (carried_days > 0 AND expired_days >= 0)
    );
    CREATE INDEX idx_att_leave_carry_due ON ${APP}.att_leave_carry_overs (expires_on)
      WHERE expired_at IS NULL;

    ALTER TABLE ${APP}.att_leave_ledger DROP CONSTRAINT chk_att_leave_ledger_type;
    ALTER TABLE ${APP}.att_leave_ledger ADD CONSTRAINT chk_att_leave_ledger_type
      CHECK (transaction_type IN ('allocation', 'manual_adjustment', 'consumption',
        'excess_to_salary_deduction', 'unpaid_to_salary_deduction',
        'conversion_consumption', 'conversion_to_salary_deduction', 'reversal',
        'absence_consumption', 'absence_to_salary_deduction',
        'carry_over', 'carry_over_expiry'));
  `);

  /* ------------------------------ SES ------------------------------- */
  await knex.raw(`
    CREATE TABLE ${APP}.ses_periods (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      period_type varchar(10) NOT NULL,
      name varchar(100) NOT NULL,
      start_date date NOT NULL,
      end_date date NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'open',
      acc_period_id uuid NULL,
      closed_by uuid NULL,
      closed_at timestamptz NULL,
      reopened_by uuid NULL,
      reopened_at timestamptz NULL,
      reopen_reason text NULL,
      reopen_count integer NOT NULL DEFAULT 0,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_ses_periods_type CHECK (period_type IN ('daily', 'weekly', 'monthly')),
      CONSTRAINT ck_ses_periods_status CHECK (status IN ('open', 'closed', 'reopened')),
      CONSTRAINT ck_ses_periods_range CHECK (end_date >= start_date),
      CONSTRAINT ck_ses_periods_reopen CHECK (
        status <> 'reopened' OR length(btrim(coalesce(reopen_reason, ''))) >= 20)
    );
    CREATE INDEX ix_ses_periods_lookup ON ${APP}.ses_periods (status, start_date, end_date);
    CREATE INDEX ix_ses_periods_branch ON ${APP}.ses_periods (branch_id, start_date);

    CREATE TABLE ${APP}.ses_sync_locked_exceptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL,
      period_id uuid NOT NULL,
      attempted_entity varchar(40) NOT NULL,
      client_generated_id varchar(64) NULL,
      business_date date NOT NULL,
      attempted_payload jsonb NULL,
      attempted_by uuid NULL,
      blocked_at timestamptz NOT NULL DEFAULT now(),
      status varchar(10) NOT NULL DEFAULT 'pending',
      resolved_by uuid NULL,
      resolved_at timestamptz NULL,
      resolution_note varchar(500) NULL,
      CONSTRAINT ck_ses_locked_exc_status CHECK (status IN ('pending', 'resolved'))
    );
    CREATE INDEX ix_ses_locked_exc_branch ON ${APP}.ses_sync_locked_exceptions (branch_id, status, blocked_at);

    CREATE TABLE ${APP}.ses_settlement_batches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      payment_method varchar(20) NOT NULL,
      period_start date NOT NULL,
      period_end date NOT NULL,
      expected_amount numeric(18,4) NOT NULL,
      payments_count integer NOT NULL,
      settled_amount numeric(18,4) NULL,
      fee_amount numeric(18,4) NOT NULL DEFAULT 0,
      variance_amount numeric(18,4) NULL,
      unexplained_amount numeric(18,4) NULL,
      tolerance_amount numeric(18,4) NOT NULL DEFAULT 0.5,
      status varchar(20) NOT NULL DEFAULT 'draft',
      bank_reference varchar(100) NULL,
      notes varchar(500) NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_ses_settlement_method CHECK (payment_method IN ('card', 'wallet', 'bank_transfer')),
      CONSTRAINT ck_ses_settlement_status
        CHECK (status IN ('draft', 'matched', 'partially_matched', 'disputed')),
      CONSTRAINT ck_ses_settlement_range CHECK (period_end >= period_start),
      CONSTRAINT ck_ses_settlement_amounts CHECK (
        expected_amount >= 0 AND fee_amount >= 0 AND tolerance_amount >= 0
        AND (settled_amount IS NULL OR settled_amount >= 0))
    );
    CREATE INDEX ix_ses_settlement_branch ON ${APP}.ses_settlement_batches (branch_id, status, created_at);

    CREATE TABLE ${APP}.ses_settlement_match_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      batch_id uuid NOT NULL REFERENCES ${APP}.ses_settlement_batches(id) ON DELETE CASCADE,
      pos_payment_id uuid NOT NULL REFERENCES ${APP}.pos_payments(id) ON DELETE RESTRICT,
      bank_reference varchar(100) NOT NULL,
      bank_statement_line_id uuid NULL,
      matched_amount numeric(18,4) NOT NULL,
      matched_by uuid NOT NULL,
      matched_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_ses_settlement_payment UNIQUE (pos_payment_id)
    );
    CREATE INDEX ix_ses_settlement_match_batch ON ${APP}.ses_settlement_match_lines (batch_id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.ses_settlement_match_lines;
    DROP TABLE IF EXISTS ${APP}.ses_settlement_batches;
    DROP TABLE IF EXISTS ${APP}.ses_sync_locked_exceptions;
    DROP TABLE IF EXISTS ${APP}.ses_periods;

    DELETE FROM ${APP}.att_leave_ledger
     WHERE transaction_type IN ('carry_over', 'carry_over_expiry');
    ALTER TABLE ${APP}.att_leave_ledger DROP CONSTRAINT chk_att_leave_ledger_type;
    ALTER TABLE ${APP}.att_leave_ledger ADD CONSTRAINT chk_att_leave_ledger_type
      CHECK (transaction_type IN ('allocation', 'manual_adjustment', 'consumption',
        'excess_to_salary_deduction', 'unpaid_to_salary_deduction',
        'conversion_consumption', 'conversion_to_salary_deduction', 'reversal',
        'absence_consumption', 'absence_to_salary_deduction'));
    DROP TABLE IF EXISTS ${APP}.att_leave_carry_overs;
    ALTER TABLE ${APP}.att_leave_types
      DROP CONSTRAINT IF EXISTS chk_att_leave_types_carry,
      DROP COLUMN IF EXISTS carry_over_enabled,
      DROP COLUMN IF EXISTS carry_over_max_days,
      DROP COLUMN IF EXISTS carry_over_expiry_months;

    DROP TABLE IF EXISTS ${APP}.hr_tip_pool_allocations;
    DROP TABLE IF EXISTS ${APP}.hr_tip_pools;
    DROP TABLE IF EXISTS ${APP}.hr_tip_settings;

    DROP TABLE IF EXISTS ${APP}.adv_plan_changes;
    ALTER TABLE ${APP}.adv_advance_requests
      DROP CONSTRAINT IF EXISTS chk_adv_requests_eligibility,
      DROP CONSTRAINT IF EXISTS chk_adv_requests_percent_base,
      DROP CONSTRAINT IF EXISTS chk_adv_requests_percent,
      DROP CONSTRAINT IF EXISTS chk_adv_requests_plan;
    UPDATE ${APP}.adv_advance_requests SET plan_type = 'installments'
     WHERE plan_type = 'percent_salary';
    ALTER TABLE ${APP}.adv_advance_requests
      ADD CONSTRAINT chk_adv_requests_plan CHECK (plan_type IS NULL OR plan_type IN
        ('installments', 'single_payment', 'manual_cash')),
      DROP COLUMN IF EXISTS eligibility_override_at,
      DROP COLUMN IF EXISTS eligibility_override_by,
      DROP COLUMN IF EXISTS eligibility_override_reason,
      DROP COLUMN IF EXISTS eligibility_reasons,
      DROP COLUMN IF EXISTS eligibility_status,
      DROP COLUMN IF EXISTS percentage_base,
      DROP COLUMN IF EXISTS percent_of_salary;
    DROP TABLE IF EXISTS ${APP}.adv_policies;
  `);
}

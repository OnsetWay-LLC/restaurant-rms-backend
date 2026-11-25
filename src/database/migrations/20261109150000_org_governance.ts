import type { Knex } from 'knex';

const APP = 'app';

/*
 * N6_ORG (SRS FR-ORG-005, 007..015, 020..022, BR-ORG-02/04..12/15/18/19/20):
 * - org_settings                        one row: SLAs, notice days, activation switch
 * - org_audit_events                    append-only audit of every ORG change
 * - org_account_requests                branch asks, mother approves (creates the account)
 * - org_policies / _versions / _overrides   inherited policies, dated values, governed override
 * - org_cost_centers                    hierarchical cost centres (shared with N7)
 * - org_dimensions / _values / _tags    analytical dimensions and tags
 * - org_intercompany_transactions / _reconciliations   Due-To / Due-From and reconciliation
 * - org_consolidation_runs / _elimination_entries / _consolidated_statements
 * - org_module_activations              dated, default-deny module activation per branch
 * - org_branch_hierarchy_history        dated restructure with history
 * - org_contract_linking_rules          which contract type may sit under which
 * - org_branch_tax_identities           dated legal / tax identity per branch
 * Keys are uuid: no sequences are created, so no sequence grants are needed.
 * Accounts / journal entries / branches are referenced with RESTRICT.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.org_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      account_request_sla_hours integer NOT NULL DEFAULT 48,
      activation_notice_days integer NOT NULL DEFAULT 7,
      enforce_activation boolean NOT NULL DEFAULT false,
      ic_auto_reconcile boolean NOT NULL DEFAULT true,
      ic_reconcile_day smallint NOT NULL DEFAULT 1,
      ic_variance_tolerance numeric(18,4) NOT NULL DEFAULT 0,
      tax_identity_notice_days integer NOT NULL DEFAULT 30,
      max_dimensions integer NOT NULL DEFAULT 20,
      last_reconcile_month varchar(7) NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NULL,
      CONSTRAINT ck_org_settings_single CHECK (id = 1),
      CONSTRAINT ck_org_settings_sla CHECK (account_request_sla_hours BETWEEN 1 AND 720),
      CONSTRAINT ck_org_settings_notice CHECK (activation_notice_days BETWEEN 0 AND 365),
      CONSTRAINT ck_org_settings_day CHECK (ic_reconcile_day BETWEEN 1 AND 28),
      CONSTRAINT ck_org_settings_tol CHECK (ic_variance_tolerance >= 0),
      CONSTRAINT ck_org_settings_taxnotice CHECK (tax_identity_notice_days BETWEEN 0 AND 365),
      CONSTRAINT ck_org_settings_dims CHECK (max_dimensions BETWEEN 1 AND 200)
    );
    INSERT INTO ${APP}.org_settings (id) VALUES (1);

    CREATE TABLE ${APP}.org_audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity varchar(40) NOT NULL,
      entity_id uuid NULL,
      event_type varchar(60) NOT NULL,
      branch_id uuid NULL,
      policy_key varchar(100) NULL,
      before_value jsonb NULL,
      after_value jsonb NULL,
      reason text NULL,
      actor_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_org_audit_entity ON ${APP}.org_audit_events (entity, entity_id);
    CREATE INDEX ix_org_audit_policy ON ${APP}.org_audit_events (policy_key, created_at);
    CREATE INDEX ix_org_audit_type ON ${APP}.org_audit_events (event_type, created_at);

    CREATE TABLE ${APP}.org_account_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      requesting_branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      proposed_parent_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      proposed_name_ar varchar(200) NOT NULL,
      proposed_name_en varchar(200) NULL,
      proposed_normal_balance varchar(10) NULL,
      proposed_statement varchar(20) NULL,
      purpose text NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'pending_approval',
      requested_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      requested_at timestamptz NOT NULL DEFAULT now(),
      decided_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      decided_at timestamptz NULL,
      decision_notes text NULL,
      created_account_id uuid NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      reminder_sent_at timestamptz NULL,
      CONSTRAINT ck_org_acc_req_status CHECK (
        status IN ('pending_approval','approving','approved','rejected','cancelled')
      ),
      CONSTRAINT ck_org_acc_req_normal CHECK (
        proposed_normal_balance IS NULL OR proposed_normal_balance IN ('debit','credit')
      ),
      CONSTRAINT ck_org_acc_req_statement CHECK (
        proposed_statement IS NULL OR proposed_statement IN ('balance_sheet','income_statement')
      )
    );
    CREATE INDEX ix_org_acc_req_status ON ${APP}.org_account_requests (status, requested_at);
    CREATE INDEX ix_org_acc_req_branch ON ${APP}.org_account_requests (requesting_branch_id);

    CREATE TABLE ${APP}.org_policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      policy_key varchar(100) NOT NULL,
      policy_type varchar(20) NOT NULL,
      description varchar(500) NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_policies_key UNIQUE (policy_key),
      CONSTRAINT ck_org_policies_type CHECK (
        policy_type IN ('number','percent','money','boolean','string','json')
      )
    );

    CREATE TABLE ${APP}.org_policy_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      policy_id uuid NOT NULL REFERENCES ${APP}.org_policies(id) ON DELETE CASCADE,
      value jsonb NOT NULL,
      effective_from date NOT NULL,
      change_reason varchar(500) NULL,
      defined_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_org_policy_versions ON ${APP}.org_policy_versions (policy_id, effective_from, created_at);

    CREATE TABLE ${APP}.org_policy_overrides (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      policy_id uuid NOT NULL REFERENCES ${APP}.org_policies(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      override_value jsonb NOT NULL,
      reason text NOT NULL,
      effective_from date NOT NULL,
      expires_at date NULL,
      include_descendants boolean NOT NULL DEFAULT false,
      status varchar(20) NOT NULL DEFAULT 'requested',
      requested_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      requested_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      approved_at timestamptz NULL,
      decision_notes text NULL,
      ended_at timestamptz NULL,
      ended_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      CONSTRAINT ck_org_override_status CHECK (
        status IN ('requested','approved','rejected','ended','expired','cancelled')
      ),
      CONSTRAINT ck_org_override_dates CHECK (expires_at IS NULL OR expires_at >= effective_from)
    );
    CREATE UNIQUE INDEX uq_org_override_open
      ON ${APP}.org_policy_overrides (policy_id, branch_id)
      WHERE status IN ('requested','approved');
    CREATE INDEX ix_org_override_branch ON ${APP}.org_policy_overrides (branch_id, status);

    CREATE TABLE ${APP}.org_cost_centers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      parent_cost_center_id uuid NULL REFERENCES ${APP}.org_cost_centers(id) ON DELETE RESTRICT,
      code varchar(30) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NULL,
      description varchar(500) NULL,
      level smallint NOT NULL DEFAULT 1,
      status varchar(10) NOT NULL DEFAULT 'active',
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_cost_centers_code UNIQUE (branch_id, code),
      CONSTRAINT ck_org_cost_centers_status CHECK (status IN ('active','inactive')),
      CONSTRAINT ck_org_cost_centers_level CHECK (level BETWEEN 1 AND 8)
    );
    CREATE INDEX ix_org_cost_centers_parent ON ${APP}.org_cost_centers (parent_cost_center_id);

    CREATE TABLE ${APP}.org_dimensions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(30) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NULL,
      description varchar(500) NULL,
      status varchar(10) NOT NULL DEFAULT 'active',
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_dimensions_code UNIQUE (code),
      CONSTRAINT ck_org_dimensions_status CHECK (status IN ('active','inactive'))
    );

    CREATE TABLE ${APP}.org_dimension_values (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      dimension_id uuid NOT NULL REFERENCES ${APP}.org_dimensions(id) ON DELETE RESTRICT,
      parent_value_id uuid NULL REFERENCES ${APP}.org_dimension_values(id) ON DELETE RESTRICT,
      code varchar(30) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NULL,
      level smallint NOT NULL DEFAULT 1,
      status varchar(10) NOT NULL DEFAULT 'active',
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_dim_values_code UNIQUE (dimension_id, code),
      CONSTRAINT ck_org_dim_values_status CHECK (status IN ('active','inactive')),
      CONSTRAINT ck_org_dim_values_level CHECK (level BETWEEN 1 AND 8)
    );

    CREATE TABLE ${APP}.org_dimension_tags (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(40) NOT NULL,
      entity_id uuid NOT NULL,
      dimension_id uuid NOT NULL REFERENCES ${APP}.org_dimensions(id) ON DELETE RESTRICT,
      dimension_value_id uuid NOT NULL REFERENCES ${APP}.org_dimension_values(id) ON DELETE RESTRICT,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_org_dim_tags UNIQUE (entity_type, entity_id, dimension_id)
    );
    CREATE INDEX ix_org_dim_tags_value ON ${APP}.org_dimension_tags (dimension_value_id);

    CREATE TABLE ${APP}.org_intercompany_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      idempotency_key varchar(100) NOT NULL,
      request_hash varchar(64) NOT NULL,
      from_branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      to_branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      currency_code char(3) NOT NULL,
      transaction_type varchar(30) NOT NULL,
      from_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      to_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      entry_date date NOT NULL,
      description varchar(500) NULL,
      status varchar(20) NOT NULL DEFAULT 'pending_posting',
      posted_journal_entry_id uuid NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE RESTRICT,
      error_code varchar(80) NULL,
      error_message text NULL,
      reversal_reason varchar(400) NULL,
      created_by uuid NOT NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      posted_at timestamptz NULL,
      CONSTRAINT uq_org_ic_key UNIQUE (idempotency_key),
      CONSTRAINT ck_org_ic_amount CHECK (amount > 0),
      CONSTRAINT ck_org_ic_branches CHECK (from_branch_id <> to_branch_id),
      CONSTRAINT ck_org_ic_type CHECK (
        transaction_type IN ('inventory_transfer','cash_transfer','shared_service')
      ),
      CONSTRAINT ck_org_ic_status CHECK (
        status IN ('pending_posting','posted','failed','reversed')
      )
    );
    CREATE INDEX ix_org_ic_from ON ${APP}.org_intercompany_transactions (from_branch_id, entry_date);
    CREATE INDEX ix_org_ic_to ON ${APP}.org_intercompany_transactions (to_branch_id, entry_date);
    CREATE INDEX ix_org_ic_status ON ${APP}.org_intercompany_transactions (status);

    CREATE TABLE ${APP}.org_intercompany_reconciliations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_a_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      branch_b_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      period_start date NOT NULL,
      period_end date NOT NULL,
      due_from_balance numeric(18,4) NOT NULL DEFAULT 0,
      due_to_balance numeric(18,4) NOT NULL DEFAULT 0,
      variance_amount numeric(18,4) NOT NULL DEFAULT 0,
      posted_count integer NOT NULL DEFAULT 0,
      unposted_count integer NOT NULL DEFAULT 0,
      variance_source jsonb NULL,
      status varchar(20) NOT NULL,
      last_run_key varchar(100) NULL,
      resolution_reason text NULL,
      adjustment_entry_id uuid NULL REFERENCES ${APP}.acc_journal_entries(id) ON DELETE RESTRICT,
      resolved_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      resolved_at timestamptz NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_ic_recon UNIQUE (branch_a_id, branch_b_id, period_start, period_end),
      CONSTRAINT ck_org_ic_recon_status CHECK (status IN ('reconciled','variance_flagged','resolved')),
      CONSTRAINT ck_org_ic_recon_dates CHECK (period_end >= period_start),
      CONSTRAINT ck_org_ic_recon_pair CHECK (branch_a_id <> branch_b_id)
    );

    CREATE TABLE ${APP}.org_consolidation_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      period_start date NOT NULL,
      period_end date NOT NULL,
      scope_key varchar(64) NOT NULL,
      version integer NOT NULL,
      mode varchar(10) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'completed',
      included_branch_ids uuid[] NOT NULL,
      root_branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      base_currency char(3) NOT NULL,
      structure jsonb NOT NULL DEFAULT '[]'::jsonb,
      notes varchar(500) NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_org_consol_version UNIQUE (period_start, period_end, scope_key, version),
      CONSTRAINT ck_org_consol_mode CHECK (mode IN ('draft','posted')),
      CONSTRAINT ck_org_consol_status CHECK (status IN ('completed','superseded')),
      CONSTRAINT ck_org_consol_dates CHECK (period_end >= period_start)
    );

    CREATE TABLE ${APP}.org_elimination_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      consolidation_run_id uuid NOT NULL REFERENCES ${APP}.org_consolidation_runs(id) ON DELETE CASCADE,
      source_transaction_id uuid NOT NULL REFERENCES ${APP}.org_intercompany_transactions(id) ON DELETE RESTRICT,
      kind varchar(15) NOT NULL,
      gl_account_id uuid NOT NULL REFERENCES ${APP}.acc_accounts(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      side varchar(6) NOT NULL,
      amount numeric(18,4) NOT NULL,
      CONSTRAINT ck_org_elim_kind CHECK (kind IN ('pnl','balance_memo')),
      CONSTRAINT ck_org_elim_side CHECK (side IN ('debit','credit')),
      CONSTRAINT ck_org_elim_amount CHECK (amount > 0)
    );
    CREATE INDEX ix_org_elim_run ON ${APP}.org_elimination_entries (consolidation_run_id);

    CREATE TABLE ${APP}.org_consolidated_statements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      consolidation_run_id uuid NOT NULL REFERENCES ${APP}.org_consolidation_runs(id) ON DELETE CASCADE,
      statement_type varchar(20) NOT NULL,
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_org_consol_stmt UNIQUE (consolidation_run_id, statement_type),
      CONSTRAINT ck_org_consol_stmt_type CHECK (statement_type IN ('income','balance_sheet'))
    );

    CREATE TABLE ${APP}.org_module_activations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      module_code varchar(20) NOT NULL,
      activated_from date NOT NULL,
      activated_to date NULL,
      status varchar(10) NOT NULL DEFAULT 'active',
      notes varchar(500) NULL,
      expiry_notified_at timestamptz NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_org_activation_status CHECK (status IN ('active','expired','revoked')),
      CONSTRAINT ck_org_activation_dates CHECK (activated_to IS NULL OR activated_to >= activated_from)
    );
    CREATE INDEX ix_org_activation_lookup
      ON ${APP}.org_module_activations (branch_id, module_code, status);

    CREATE TABLE ${APP}.org_branch_hierarchy_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      old_parent_branch_id uuid NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      new_parent_branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      old_hierarchy_path text NOT NULL,
      new_hierarchy_path text NULL,
      effective_date date NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'scheduled',
      reason varchar(500) NULL,
      requested_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      applied_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_org_hier_status CHECK (status IN ('scheduled','applied','cancelled'))
    );
    CREATE INDEX ix_org_hier_branch ON ${APP}.org_branch_hierarchy_history (branch_id, effective_date);

    CREATE TABLE ${APP}.org_contract_linking_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      parent_contract_type varchar(30) NOT NULL,
      child_contract_type varchar(30) NOT NULL,
      is_allowed boolean NOT NULL,
      updated_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      updated_at timestamptz NULL,
      CONSTRAINT uq_org_linking_pair UNIQUE (parent_contract_type, child_contract_type)
    );

    CREATE TABLE ${APP}.org_branch_tax_identities (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      legal_name varchar(300) NOT NULL,
      tax_registration_no varchar(40) NOT NULL,
      commercial_registration_no varchar(40) NULL,
      country_code char(2) NOT NULL,
      valid_from date NOT NULL,
      valid_to date NULL,
      expiry_notified_at timestamptz NULL,
      created_by uuid NULL REFERENCES ${APP}.sec_users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_org_tax_identity_dates CHECK (valid_to IS NULL OR valid_to >= valid_from)
    );
    CREATE INDEX ix_org_tax_identity_branch
      ON ${APP}.org_branch_tax_identities (branch_id, valid_from);
  `);

  /*
   * Back-fill the legal identity from the tax configuration the branches
   * already have (valid from the beginning of time, open ended), so EIV
   * keeps working the day the table is switched on.
   */
  await knex.raw(`
    INSERT INTO ${APP}.org_branch_tax_identities
      (branch_id, legal_name, tax_registration_no, commercial_registration_no,
       country_code, valid_from)
    SELECT b.id,
           b.name,
           c.tax_registration_number,
           c.commercial_registration_number,
           upper(left(b.country_code, 2)),
           DATE '2000-01-01'
      FROM ${APP}.tax_branch_config c
      JOIN ${APP}.branches b ON b.id = c.branch_id
     WHERE c.tax_registration_number IS NOT NULL
       AND length(btrim(c.tax_registration_number)) > 0
  `);

  /*
   * Default linking rules (BR-ORG-02): a company-owned branch may not sit
   * under a franchise / third-party managed parent unless the rule is
   * switched on explicitly.
   */
  await knex.raw(`
    INSERT INTO ${APP}.org_contract_linking_rules
      (parent_contract_type, child_contract_type, is_allowed)
    VALUES
      ('company_owned','company_owned', true),
      ('company_owned','franchise', true),
      ('company_owned','managed_third_party', true),
      ('franchise','franchise', true),
      ('franchise','managed_third_party', true),
      ('franchise','company_owned', false),
      ('managed_third_party','managed_third_party', true),
      ('managed_third_party','franchise', true),
      ('managed_third_party','company_owned', false)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.org_branch_tax_identities;
    DROP TABLE IF EXISTS ${APP}.org_contract_linking_rules;
    DROP TABLE IF EXISTS ${APP}.org_branch_hierarchy_history;
    DROP TABLE IF EXISTS ${APP}.org_module_activations;
    DROP TABLE IF EXISTS ${APP}.org_consolidated_statements;
    DROP TABLE IF EXISTS ${APP}.org_elimination_entries;
    DROP TABLE IF EXISTS ${APP}.org_consolidation_runs;
    DROP TABLE IF EXISTS ${APP}.org_intercompany_reconciliations;
    DROP TABLE IF EXISTS ${APP}.org_intercompany_transactions;
    DROP TABLE IF EXISTS ${APP}.org_dimension_tags;
    DROP TABLE IF EXISTS ${APP}.org_dimension_values;
    DROP TABLE IF EXISTS ${APP}.org_dimensions;
    DROP TABLE IF EXISTS ${APP}.org_cost_centers;
    DROP TABLE IF EXISTS ${APP}.org_policy_overrides;
    DROP TABLE IF EXISTS ${APP}.org_policy_versions;
    DROP TABLE IF EXISTS ${APP}.org_policies;
    DROP TABLE IF EXISTS ${APP}.org_account_requests;
    DROP TABLE IF EXISTS ${APP}.org_audit_events;
    DROP TABLE IF EXISTS ${APP}.org_settings;
  `);
}

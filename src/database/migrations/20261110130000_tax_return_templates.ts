import type { Knex } from 'knex';

import { installSystemTemplates } from '../../modules/accounting/tax-engine/tax-template.installer';

const S = 'app';

/*
 * T2_TAX_RETURN (2026-11-10): the internal tax return becomes data-driven
 * and multi-country.
 *
 *  tax_regimes / tax_regime_rates      country + tax type (VAT, GST, special,
 *                                      withholding ...) and the reference rates
 *  tax_return_templates / _boxes       a return form as data: boxes, formulas,
 *                                      due-date rule, penalty rule (versioned)
 *  tax_template_assignments            which template a country / branch uses
 *  tax_group_return_classes            how a tax group is reported: standard,
 *                                      zero-rated, export, non-taxable, exempt
 *  tax_special_groups / _rates / tags  special-tax goods groups and their tags
 *  acc_customs_declarations / _lines   customs register (boxes 3, 4, 5, 8)
 *  acc_tax_adjustments                 adjustment movements (boxes 12, 13)
 *  acc_tax_return_events               audit trail of a return
 *  acc_tax_period_locks                period locking after approval
 *  tax_return_settings                 one row of switches
 *
 * acc_tax_returns gets the template columns, the due date and the payment
 * record; the form_code check (JO_GST / JO_SPECIAL only) is dropped.
 * acc_tax_input_reviews also reviews customs declarations.
 * No sequences (uuid keys), so no sequence grants are needed.
 * The shipped regimes and templates are inserted at the end.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.tax_regimes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL UNIQUE,
      country_code varchar(2) NOT NULL,
      tax_kind varchar(20) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NOT NULL,
      tax_name_ar varchar(120) NOT NULL,
      tax_name_en varchar(120) NOT NULL,
      authority_ar varchar(200) NULL,
      authority_en varchar(200) NULL,
      notes text NULL,
      is_active boolean NOT NULL DEFAULT true,
      is_system boolean NOT NULL DEFAULT false,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_tax_regimes_code CHECK (code ~ '^[A-Z][A-Z0-9_]{1,39}$'),
      CONSTRAINT ck_tax_regimes_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_tax_regimes_kind CHECK (tax_kind IN ('vat','gst','sales_tax','special','withholding','other'))
    );
    CREATE INDEX ix_tax_regimes_country ON ${S}.tax_regimes (country_code);

    CREATE TABLE ${S}.tax_regime_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      regime_id uuid NOT NULL REFERENCES ${S}.tax_regimes (id) ON DELETE CASCADE,
      code varchar(40) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NOT NULL,
      treatment varchar(12) NOT NULL,
      rate_value numeric(9,4) NOT NULL,
      effective_from date NOT NULL,
      effective_to date NULL,
      source text NULL,
      cancelled_at timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_tax_regime_rates_treatment CHECK (treatment IN ('standard','reduced','zero_rated','exempt','special')),
      CONSTRAINT ck_tax_regime_rates_value CHECK (rate_value >= 0 AND rate_value <= 100),
      CONSTRAINT ck_tax_regime_rates_period CHECK (effective_to IS NULL OR effective_to >= effective_from),
      CONSTRAINT uq_tax_regime_rates UNIQUE (regime_id, code, effective_from)
    );

    CREATE TABLE ${S}.tax_return_templates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL,
      version integer NOT NULL DEFAULT 1,
      status varchar(10) NOT NULL DEFAULT 'draft',
      regime_id uuid NULL REFERENCES ${S}.tax_regimes (id) ON DELETE RESTRICT,
      country_code varchar(2) NOT NULL,
      tax_kind varchar(20) NOT NULL,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NOT NULL,
      official_form_code varchar(40) NULL,
      period_months smallint NULL,
      due_date_rule jsonb NOT NULL,
      penalty_rule jsonb NULL,
      net_payable_expr text NOT NULL,
      carry_box varchar(12) NULL,
      checks jsonb NOT NULL DEFAULT '[]'::jsonb,
      sources jsonb NOT NULL DEFAULT '[]'::jsonb,
      notes text NULL,
      is_system boolean NOT NULL DEFAULT false,
      cloned_from_id uuid NULL REFERENCES ${S}.tax_return_templates (id) ON DELETE SET NULL,
      activated_at timestamptz NULL,
      activated_by uuid NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT uq_tax_return_templates UNIQUE (code, version),
      CONSTRAINT ck_tax_return_templates_code CHECK (code ~ '^[A-Z][A-Z0-9_]{1,39}$'),
      CONSTRAINT ck_tax_return_templates_status CHECK (status IN ('draft','active','archived')),
      CONSTRAINT ck_tax_return_templates_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_tax_return_templates_period CHECK (period_months IS NULL OR period_months IN (1,2,3,4,6,12))
    );
    CREATE UNIQUE INDEX uq_tax_return_templates_active
      ON ${S}.tax_return_templates (code) WHERE status = 'active';
    CREATE INDEX ix_tax_return_templates_country ON ${S}.tax_return_templates (country_code, status);

    CREATE TABLE ${S}.tax_return_template_boxes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      template_id uuid NOT NULL REFERENCES ${S}.tax_return_templates (id) ON DELETE CASCADE,
      key varchar(12) NOT NULL,
      section varchar(12) NOT NULL,
      sort_order integer NOT NULL,
      label_ar varchar(400) NOT NULL,
      label_en varchar(400) NOT NULL,
      memo boolean NOT NULL DEFAULT false,
      official_no varchar(12) NULL,
      official_ref text NULL,
      verification varchar(20) NOT NULL DEFAULT 'user',
      value_spec jsonb NULL,
      tax_spec jsonb NULL,
      manual_group varchar(40) NULL,
      help_ar text NULL,
      help_en text NULL,
      CONSTRAINT uq_tax_return_template_boxes UNIQUE (template_id, key),
      CONSTRAINT ck_tax_return_template_boxes_section CHECK (section IN ('sales','purchases','totals','adjustments')),
      CONSTRAINT ck_tax_return_template_boxes_verification CHECK (verification IN ('official_text','sample_return','user')),
      CONSTRAINT ck_tax_return_template_boxes_cols CHECK (value_spec IS NOT NULL OR tax_spec IS NOT NULL)
    );

    CREATE TABLE ${S}.tax_template_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      template_code varchar(40) NOT NULL,
      country_code varchar(2) NULL,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE CASCADE,
      effective_from date NOT NULL,
      effective_to date NULL,
      note varchar(300) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      cancelled_at timestamptz NULL,
      CONSTRAINT ck_tax_template_assignments_scope CHECK (country_code IS NOT NULL OR branch_id IS NOT NULL),
      CONSTRAINT ck_tax_template_assignments_country CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_tax_template_assignments_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
    );
    CREATE INDEX ix_tax_template_assignments ON ${S}.tax_template_assignments (template_code, effective_from);

    CREATE TABLE ${S}.tax_group_return_classes (
      tax_group_code varchar(40) PRIMARY KEY,
      return_class varchar(12) NOT NULL,
      note varchar(300) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_tax_group_return_classes CHECK (return_class IN ('standard','zero_rated','export','non_taxable','exempt'))
    );

    CREATE TABLE ${S}.tax_special_groups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code varchar(40) NOT NULL UNIQUE,
      name_ar varchar(200) NOT NULL,
      name_en varchar(200) NOT NULL,
      calc_method varchar(12) NOT NULL DEFAULT 'ad_valorem',
      unit varchar(20) NULL,
      country_code varchar(2) NOT NULL DEFAULT 'JO',
      is_active boolean NOT NULL DEFAULT true,
      notes varchar(500) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_tax_special_groups_code CHECK (code ~ '^[A-Z0-9_]+$'),
      CONSTRAINT ck_tax_special_groups_method CHECK (calc_method IN ('ad_valorem','specific')),
      CONSTRAINT ck_tax_special_groups_unit CHECK (calc_method = 'ad_valorem' OR unit IS NOT NULL)
    );

    CREATE TABLE ${S}.tax_special_group_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      group_id uuid NOT NULL REFERENCES ${S}.tax_special_groups (id) ON DELETE RESTRICT,
      rate_value numeric(14,4) NOT NULL,
      effective_from date NOT NULL,
      effective_to date NULL,
      reference varchar(200) NULL,
      cancelled_at timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_tax_special_group_rates_value CHECK (rate_value >= 0),
      CONSTRAINT ck_tax_special_group_rates_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
    );
    CREATE INDEX ix_tax_special_group_rates ON ${S}.tax_special_group_rates (group_id, effective_from);

    CREATE TABLE ${S}.tax_special_item_tags (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope varchar(16) NOT NULL,
      item_id uuid NOT NULL,
      special_group_id uuid NOT NULL REFERENCES ${S}.tax_special_groups (id) ON DELETE RESTRICT,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_tax_special_item_tags_scope CHECK (scope IN ('menu_item','inventory_item')),
      CONSTRAINT uq_tax_special_item_tags UNIQUE (scope, item_id)
    );
    CREATE INDEX ix_tax_special_item_tags_group ON ${S}.tax_special_item_tags (special_group_id);

    CREATE TABLE ${S}.acc_customs_declarations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      book_branch_id uuid NOT NULL REFERENCES ${S}.acc_books (branch_id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      declaration_no varchar(60) NOT NULL,
      declaration_type varchar(20) NOT NULL DEFAULT 'import',
      declaration_date date NOT NULL,
      customs_center varchar(120) NULL,
      supplier_name varchar(200) NULL,
      supplier_country varchar(2) NULL,
      currency_code varchar(3) NULL,
      foreign_amount numeric(18,4) NULL,
      exchange_rate numeric(18,8) NULL,
      status varchar(8) NOT NULL DEFAULT 'draft',
      tax_deferred boolean NOT NULL DEFAULT false,
      deferral_decision_ref varchar(100) NULL,
      deferred_until date NULL,
      pur_invoice_id uuid NULL,
      journal_entry_id uuid NULL,
      notes varchar(1000) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      posted_by uuid NULL,
      posted_at timestamptz NULL,
      voided_by uuid NULL,
      voided_at timestamptz NULL,
      void_reason varchar(500) NULL,
      CONSTRAINT ck_acc_customs_type CHECK (declaration_type IN ('import','imported_service','export')),
      CONSTRAINT ck_acc_customs_status CHECK (status IN ('draft','posted','void')),
      CONSTRAINT ck_acc_customs_deferred CHECK (NOT tax_deferred OR declaration_type = 'import'),
      CONSTRAINT uq_acc_customs_no UNIQUE (book_branch_id, declaration_type, declaration_no)
    );
    CREATE INDEX ix_acc_customs_period ON ${S}.acc_customs_declarations (book_branch_id, declaration_date) WHERE status = 'posted';

    CREATE TABLE ${S}.acc_customs_declaration_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      declaration_id uuid NOT NULL REFERENCES ${S}.acc_customs_declarations (id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      description varchar(300) NULL,
      hs_code varchar(20) NULL,
      treatment varchar(12) NOT NULL DEFAULT 'standard',
      tax_group_code varchar(40) NULL,
      tax_rate numeric(7,4) NOT NULL DEFAULT 0,
      value numeric(18,4) NOT NULL,
      duty_amount numeric(18,4) NOT NULL DEFAULT 0,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      special_group_id uuid NULL REFERENCES ${S}.tax_special_groups (id) ON DELETE RESTRICT,
      special_tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      target varchar(12) NOT NULL DEFAULT 'inventory',
      CONSTRAINT uq_acc_customs_lines UNIQUE (declaration_id, line_no),
      CONSTRAINT ck_acc_customs_lines_treatment CHECK (treatment IN ('standard','zero_rated','exempt')),
      CONSTRAINT ck_acc_customs_lines_target CHECK (target IN ('inventory','asset','expense')),
      CONSTRAINT ck_acc_customs_lines_amounts CHECK (value >= 0 AND tax_amount >= 0 AND duty_amount >= 0 AND special_tax_amount >= 0)
    );

    CREATE TABLE ${S}.acc_tax_adjustments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      book_branch_id uuid NOT NULL REFERENCES ${S}.acc_books (branch_id) ON DELETE RESTRICT,
      branch_id uuid NULL REFERENCES ${S}.branches (id) ON DELETE RESTRICT,
      template_code varchar(40) NOT NULL,
      direction varchar(20) NOT NULL,
      adjustment_date date NOT NULL,
      amount numeric(18,4) NOT NULL,
      reason varchar(500) NOT NULL,
      reference varchar(100) NULL,
      status varchar(8) NOT NULL DEFAULT 'active',
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      voided_by uuid NULL,
      voided_at timestamptz NULL,
      void_reason varchar(300) NULL,
      CONSTRAINT ck_acc_tax_adjustments_dir CHECK (direction IN ('in_favour_registrant','in_favour_department')),
      CONSTRAINT ck_acc_tax_adjustments_amount CHECK (amount > 0),
      CONSTRAINT ck_acc_tax_adjustments_status CHECK (status IN ('active','void'))
    );
    CREATE INDEX ix_acc_tax_adjustments ON ${S}.acc_tax_adjustments (book_branch_id, template_code, adjustment_date) WHERE status = 'active';

    CREATE TABLE ${S}.tax_return_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      enforce_period_lock boolean NOT NULL DEFAULT true,
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_tax_return_settings_single CHECK (id = 1)
    );
    INSERT INTO ${S}.tax_return_settings (id) VALUES (1);

    ALTER TABLE ${S}.acc_tax_returns DROP CONSTRAINT IF EXISTS chk_acc_tax_returns_form;
    ALTER TABLE ${S}.acc_tax_returns
      ALTER COLUMN form_code TYPE varchar(40),
      ADD COLUMN template_id uuid NULL REFERENCES ${S}.tax_return_templates (id) ON DELETE RESTRICT,
      ADD COLUMN template_code varchar(40) NULL,
      ADD COLUMN template_version integer NULL,
      ADD COLUMN template_definition jsonb NULL,
      ADD COLUMN due_date date NULL,
      ADD COLUMN paid_amount numeric(18,4) NULL,
      ADD COLUMN paid_on date NULL,
      ADD COLUMN payment_reference varchar(100) NULL,
      ADD COLUMN payment_recorded_by uuid NULL;
    UPDATE ${S}.acc_tax_returns SET template_code = form_code WHERE template_code IS NULL;

    CREATE TABLE ${S}.acc_tax_return_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      return_id uuid NOT NULL REFERENCES ${S}.acc_tax_returns (id) ON DELETE CASCADE,
      event varchar(30) NOT NULL,
      actor uuid NULL,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      details jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX ix_acc_tax_return_events ON ${S}.acc_tax_return_events (return_id, occurred_at);

    CREATE TABLE ${S}.acc_tax_period_locks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      book_branch_id uuid NOT NULL REFERENCES ${S}.acc_books (branch_id) ON DELETE RESTRICT,
      template_code varchar(40) NOT NULL,
      period_from date NOT NULL,
      period_to date NOT NULL,
      return_id uuid NOT NULL REFERENCES ${S}.acc_tax_returns (id) ON DELETE CASCADE,
      locked_by uuid NULL,
      locked_at timestamptz NOT NULL DEFAULT now(),
      released_at timestamptz NULL,
      released_by uuid NULL,
      release_reason varchar(300) NULL,
      CONSTRAINT ck_acc_tax_period_locks_period CHECK (period_from <= period_to)
    );
    CREATE INDEX ix_acc_tax_period_locks ON ${S}.acc_tax_period_locks (book_branch_id, period_from, period_to) WHERE released_at IS NULL;

    ALTER TABLE ${S}.acc_tax_input_reviews DROP CONSTRAINT IF EXISTS chk_acc_tax_input_reviews_type;
    ALTER TABLE ${S}.acc_tax_input_reviews
      ADD CONSTRAINT chk_acc_tax_input_reviews_type
      CHECK (document_type IN ('invoice','supplier_return','customs_declaration'));
  `);

  await installSystemTemplates(knex);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DELETE FROM ${S}.acc_tax_input_reviews WHERE document_type = 'customs_declaration';
    ALTER TABLE ${S}.acc_tax_input_reviews DROP CONSTRAINT IF EXISTS chk_acc_tax_input_reviews_type;
    ALTER TABLE ${S}.acc_tax_input_reviews
      ADD CONSTRAINT chk_acc_tax_input_reviews_type CHECK (document_type IN ('invoice','supplier_return'));

    DROP TABLE IF EXISTS ${S}.acc_tax_period_locks;
    DROP TABLE IF EXISTS ${S}.acc_tax_return_events;

    ALTER TABLE ${S}.acc_tax_returns
      DROP COLUMN IF EXISTS payment_recorded_by,
      DROP COLUMN IF EXISTS payment_reference,
      DROP COLUMN IF EXISTS paid_on,
      DROP COLUMN IF EXISTS paid_amount,
      DROP COLUMN IF EXISTS due_date,
      DROP COLUMN IF EXISTS template_definition,
      DROP COLUMN IF EXISTS template_version,
      DROP COLUMN IF EXISTS template_code,
      DROP COLUMN IF EXISTS template_id;
    DELETE FROM ${S}.acc_tax_returns WHERE form_code NOT IN ('JO_GST','JO_SPECIAL');
    ALTER TABLE ${S}.acc_tax_returns ALTER COLUMN form_code TYPE varchar(20);
    ALTER TABLE ${S}.acc_tax_returns
      ADD CONSTRAINT chk_acc_tax_returns_form CHECK (form_code IN ('JO_GST','JO_SPECIAL'));

    DROP TABLE IF EXISTS ${S}.tax_return_settings;
    DROP TABLE IF EXISTS ${S}.acc_tax_adjustments;
    DROP TABLE IF EXISTS ${S}.acc_customs_declaration_lines;
    DROP TABLE IF EXISTS ${S}.acc_customs_declarations;
    DROP TABLE IF EXISTS ${S}.tax_special_item_tags;
    DROP TABLE IF EXISTS ${S}.tax_special_group_rates;
    DROP TABLE IF EXISTS ${S}.tax_special_groups;
    DROP TABLE IF EXISTS ${S}.tax_group_return_classes;
    DROP TABLE IF EXISTS ${S}.tax_template_assignments;
    DROP TABLE IF EXISTS ${S}.tax_return_template_boxes;
    DROP TABLE IF EXISTS ${S}.tax_return_templates;
    DROP TABLE IF EXISTS ${S}.tax_regime_rates;
    DROP TABLE IF EXISTS ${S}.tax_regimes;
  `);
}

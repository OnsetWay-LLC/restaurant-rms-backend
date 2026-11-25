import type { Knex } from 'knex';

const S = 'app';

/*
 * N8_MISC (wave 3) - banking leftovers, GEO country packs, direct-channel
 * ledger / push / social / combos, recipe allergens + nutrition, quality
 * dish meals + compliance schedule.
 *
 * - bnk_account_transfers (+ sequence bnk_transfer_number_seq with runtime
 *   grants), statement import formats ofx / camt, issued cheque lifecycle
 *   (deposited / bounced / replace) + alert config and log.
 * - geo_country_packs, geo_country_pack_versions, geo_payment_providers.
 * - drc_pos_settlements, drc_device_tokens, drc_push_log, drc_status_push,
 *   drc_social_identities, drc_cart_combos, drc_order_lines.combo_id.
 * - rcp_item_allergens, rcp_item_nutrition, rcp_version_allergen_overrides,
 *   rcp_version_nutrition, rcp_allergen_audit.
 * - qlt_dish_meal_groups, qlt_staff_meals.dish_group_id,
 *   qlt_compliance_schedules and the alert rule compliance_check_due.
 * Additive only: no existing column is dropped or retyped.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE SEQUENCE IF NOT EXISTS ${S}.bnk_transfer_number_seq START 1;

    /* ------------------------------ banking ------------------------------ */
    CREATE TABLE ${S}.bnk_account_transfers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      transfer_number varchar(30) NOT NULL UNIQUE,
      status varchar(10) NOT NULL DEFAULT 'draft',
      transfer_date date NOT NULL,
      from_bank_account_id uuid NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      from_gl_account_id uuid NOT NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      from_branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      from_currency varchar(3) NOT NULL,
      to_bank_account_id uuid NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      to_gl_account_id uuid NOT NULL REFERENCES ${S}.acc_accounts(id) ON DELETE RESTRICT,
      to_branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      to_currency varchar(3) NOT NULL,
      amount numeric(18,4) NOT NULL,
      exchange_rate numeric(18,8) NOT NULL DEFAULT 1,
      to_amount numeric(18,4) NOT NULL,
      reference varchar(100) NULL,
      notes varchar(500) NULL,
      journal_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      void_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      void_reason varchar(500) NULL,
      void_requested_by uuid NULL,
      void_requested_at timestamptz NULL,
      idempotency_key varchar(100) NOT NULL UNIQUE,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      approved_by uuid NULL,
      approved_at timestamptz NULL,
      voided_by uuid NULL,
      voided_at timestamptz NULL,
      CONSTRAINT ck_bnk_transfer_status CHECK (status IN ('draft','posted','voided')),
      CONSTRAINT ck_bnk_transfer_amount CHECK (amount > 0 AND to_amount > 0 AND exchange_rate > 0),
      CONSTRAINT ck_bnk_transfer_accounts CHECK (from_gl_account_id <> to_gl_account_id)
    );
    CREATE INDEX ix_bnk_transfers_status ON ${S}.bnk_account_transfers (status, transfer_date);
    CREATE INDEX ix_bnk_transfers_from ON ${S}.bnk_account_transfers (from_bank_account_id);
    CREATE INDEX ix_bnk_transfers_to ON ${S}.bnk_account_transfers (to_bank_account_id);

    ALTER TABLE ${S}.bnk_statement_imports DROP CONSTRAINT IF EXISTS ck_bnk_import_format;
    ALTER TABLE ${S}.bnk_statement_imports
      ADD CONSTRAINT ck_bnk_import_format CHECK (file_format IN ('csv','mt940','ofx','camt'));

    ALTER TABLE ${S}.chq_issued_cheques DROP CONSTRAINT IF EXISTS ck_chq_status;
    ALTER TABLE ${S}.chq_issued_cheques
      ADD CONSTRAINT ck_chq_status CHECK (status IN ('pending','deposited','cleared','bounced','cancelled'));
    ALTER TABLE ${S}.chq_issued_cheques
      ADD COLUMN presented_on date NULL,
      ADD COLUMN bounced_reason_code varchar(30) NULL,
      ADD COLUMN bounced_note varchar(500) NULL,
      ADD COLUMN bounced_at timestamptz NULL,
      ADD COLUMN bounced_by uuid NULL,
      ADD COLUMN bounce_entry_id uuid NULL REFERENCES ${S}.acc_journal_entries(id) ON DELETE RESTRICT,
      ADD COLUMN replaces_cheque_id uuid NULL REFERENCES ${S}.chq_issued_cheques(id) ON DELETE RESTRICT,
      ADD COLUMN replaced_by_cheque_id uuid NULL REFERENCES ${S}.chq_issued_cheques(id) ON DELETE RESTRICT,
      ADD COLUMN replace_note varchar(500) NULL;
    CREATE INDEX ix_chq_replaces ON ${S}.chq_issued_cheques (replaces_cheque_id) WHERE replaces_cheque_id IS NOT NULL;
    CREATE INDEX ix_chq_due_open ON ${S}.chq_issued_cheques (due_date) WHERE status IN ('pending','deposited');

    CREATE TABLE ${S}.chq_alert_config (
      id smallint PRIMARY KEY DEFAULT 1,
      is_enabled boolean NOT NULL DEFAULT true,
      days_before_due integer NOT NULL DEFAULT 3,
      channel_in_app boolean NOT NULL DEFAULT true,
      channel_email boolean NOT NULL DEFAULT false,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_chq_alert_single CHECK (id = 1),
      CONSTRAINT ck_chq_alert_days CHECK (days_before_due BETWEEN 0 AND 60)
    );
    INSERT INTO ${S}.chq_alert_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

    CREATE TABLE ${S}.chq_alert_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cheque_id uuid NOT NULL REFERENCES ${S}.chq_issued_cheques(id) ON DELETE CASCADE,
      alert_date date NOT NULL,
      severity varchar(10) NOT NULL,
      status varchar(25) NOT NULL,
      due_date date NOT NULL,
      days_left integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_chq_alert_severity CHECK (severity IN ('warning','critical')),
      CONSTRAINT ck_chq_alert_status CHECK (status IN ('sent','skipped_no_channel','failed')),
      CONSTRAINT uq_chq_alert_day UNIQUE (cheque_id, alert_date)
    );
    CREATE INDEX ix_chq_alert_date ON ${S}.chq_alert_log (alert_date DESC);

    /* -------------------------------- GEO ---------------------------------- */
    CREATE TABLE ${S}.geo_country_packs (
      country_code varchar(2) PRIMARY KEY,
      name_ar varchar(100) NOT NULL,
      name_en varchar(100) NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'draft',
      version integer NOT NULL DEFAULT 1,
      effective_from date NULL,
      currency_code varchar(3) NOT NULL,
      currency_decimals smallint NOT NULL,
      currency_symbol_ar varchar(10) NOT NULL,
      currency_symbol_en varchar(10) NOT NULL,
      default_locale varchar(10) NOT NULL,
      languages jsonb NOT NULL DEFAULT '["ar","en"]'::jsonb,
      timezone varchar(60) NOT NULL,
      phone_dial_code varchar(6) NOT NULL,
      phone_national_regex varchar(200) NOT NULL,
      phone_example varchar(30) NOT NULL,
      vat_enabled boolean NOT NULL DEFAULT false,
      vat_standard_rate numeric(6,3) NOT NULL DEFAULT 0,
      vat_name_ar varchar(60) NOT NULL DEFAULT 'ضريبة القيمة المضافة',
      vat_name_en varchar(60) NOT NULL DEFAULT 'VAT',
      tax_id_label_ar varchar(80) NOT NULL DEFAULT 'الرقم الضريبي',
      tax_id_label_en varchar(80) NOT NULL DEFAULT 'Tax ID',
      tax_id_regex varchar(200) NULL,
      date_format varchar(20) NOT NULL DEFAULT 'DD/MM/YYYY',
      week_start smallint NOT NULL DEFAULT 6,
      weekend_days jsonb NOT NULL DEFAULT '[5,6]'::jsonb,
      rtl boolean NOT NULL DEFAULT true,
      e_invoicing_system varchar(40) NULL,
      document_labels jsonb NOT NULL DEFAULT '{}'::jsonb,
      payment_methods jsonb NOT NULL DEFAULT '[]'::jsonb,
      legal_review_status varchar(10) NOT NULL DEFAULT 'pending',
      legal_reviewed_by uuid NULL,
      legal_reviewed_at timestamptz NULL,
      legal_review_note varchar(500) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_geo_pack_code CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_geo_pack_status CHECK (status IN ('draft','published')),
      CONSTRAINT ck_geo_pack_review CHECK (legal_review_status IN ('pending','reviewed')),
      CONSTRAINT ck_geo_pack_decimals CHECK (currency_decimals BETWEEN 0 AND 4),
      CONSTRAINT ck_geo_pack_vat CHECK (vat_standard_rate >= 0 AND vat_standard_rate <= 100),
      CONSTRAINT ck_geo_pack_week CHECK (week_start BETWEEN 0 AND 6)
    );

    CREATE TABLE ${S}.geo_country_pack_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      country_code varchar(2) NOT NULL REFERENCES ${S}.geo_country_packs(country_code) ON DELETE CASCADE,
      version integer NOT NULL,
      effective_from date NULL,
      effective_to date NULL,
      snapshot jsonb NOT NULL,
      changed_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_geo_pack_version UNIQUE (country_code, version)
    );

    CREATE TABLE ${S}.geo_payment_providers (
      provider_code varchar(40) PRIMARY KEY,
      name_ar varchar(100) NOT NULL,
      name_en varchar(100) NOT NULL,
      kind varchar(30) NOT NULL,
      countries jsonb NOT NULL DEFAULT '[]'::jsonb,
      countries_verified boolean NOT NULL DEFAULT false,
      currencies jsonb NOT NULL DEFAULT '[]'::jsonb,
      capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
      adapter_status varchar(10) NOT NULL DEFAULT 'planned',
      is_enabled boolean NOT NULL DEFAULT false,
      public_config jsonb NOT NULL DEFAULT '{}'::jsonb,
      sort_order integer NOT NULL DEFAULT 100,
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_geo_provider_adapter CHECK (adapter_status IN ('built','planned')),
      CONSTRAINT ck_geo_provider_enabled CHECK (NOT is_enabled OR adapter_status = 'built')
    );

    /* --------------------------- direct channels ------------------------- */
    ALTER TABLE ${S}.drc_order_lines ADD COLUMN combo_id uuid NULL REFERENCES ${S}.mnu_combos(id) ON DELETE SET NULL;

    CREATE TABLE ${S}.drc_cart_combos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cart_id uuid NOT NULL REFERENCES ${S}.drc_carts(id) ON DELETE CASCADE,
      combo_id uuid NOT NULL REFERENCES ${S}.mnu_combos(id) ON DELETE RESTRICT,
      quantity numeric(18,3) NOT NULL,
      selections jsonb NOT NULL DEFAULT '[]'::jsonb,
      notes varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_cart_combos_qty CHECK (quantity > 0)
    );
    CREATE INDEX ix_drc_cart_combos_cart ON ${S}.drc_cart_combos (cart_id);

    CREATE TABLE ${S}.drc_pos_settlements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL UNIQUE REFERENCES ${S}.drc_orders(id) ON DELETE CASCADE,
      pos_order_id uuid NOT NULL REFERENCES ${S}.pos_orders(id) ON DELETE RESTRICT,
      pos_payment_id uuid NULL REFERENCES ${S}.pos_payments(id) ON DELETE SET NULL,
      kind varchar(10) NOT NULL,
      method varchar(20) NOT NULL,
      charged_amount numeric(18,4) NOT NULL,
      posted_amount numeric(18,4) NULL,
      difference numeric(18,4) NULL,
      status varchar(10) NOT NULL,
      attempts integer NOT NULL DEFAULT 1,
      error varchar(300) NULL,
      posted_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_settle_kind CHECK (kind IN ('online','cod')),
      CONSTRAINT ck_drc_settle_status CHECK (status IN ('posted','failed'))
    );
    CREATE INDEX ix_drc_settle_status ON ${S}.drc_pos_settlements (status, updated_at);

    CREATE TABLE ${S}.drc_device_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${S}.crm_customers(id) ON DELETE CASCADE,
      platform varchar(10) NOT NULL,
      token varchar(500) NOT NULL UNIQUE,
      app_version varchar(30) NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_drc_device_platform CHECK (platform IN ('ios','android','web'))
    );
    CREATE INDEX ix_drc_device_customer ON ${S}.drc_device_tokens (customer_id) WHERE is_active;

    CREATE TABLE ${S}.drc_push_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${S}.crm_customers(id) ON DELETE CASCADE,
      device_id uuid NULL REFERENCES ${S}.drc_device_tokens(id) ON DELETE SET NULL,
      event varchar(60) NOT NULL,
      title varchar(100) NOT NULL,
      body varchar(300) NOT NULL,
      status varchar(10) NOT NULL,
      provider varchar(30) NOT NULL,
      provider_ref varchar(150) NULL,
      error varchar(300) NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_drc_push_customer ON ${S}.drc_push_log (customer_id, created_at DESC);

    CREATE TABLE ${S}.drc_status_push (
      order_id uuid PRIMARY KEY REFERENCES ${S}.drc_orders(id) ON DELETE CASCADE,
      last_status varchar(30) NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${S}.drc_social_identities (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${S}.crm_customers(id) ON DELETE CASCADE,
      provider varchar(20) NOT NULL,
      subject varchar(200) NOT NULL,
      email varchar(200) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_drc_social_subject UNIQUE (provider, subject),
      CONSTRAINT uq_drc_social_customer UNIQUE (customer_id, provider)
    );

    /* ------------------------------ recipes ------------------------------ */
    CREATE TABLE ${S}.rcp_item_allergens (
      item_id uuid NOT NULL REFERENCES ${S}.inv_items(id) ON DELETE CASCADE,
      allergen_code varchar(20) NOT NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (item_id, allergen_code),
      CONSTRAINT ck_rcp_item_allergen CHECK (allergen_code IN
        ('gluten','dairy','eggs','nuts','peanuts','fish','shellfish','soy','sesame','mustard','celery','sulphites'))
    );

    CREATE TABLE ${S}.rcp_item_nutrition (
      item_id uuid PRIMARY KEY REFERENCES ${S}.inv_items(id) ON DELETE CASCADE,
      ref_qty numeric(18,6) NOT NULL DEFAULT 1,
      calories numeric(12,3) NULL,
      protein_g numeric(12,3) NULL,
      carbs_g numeric(12,3) NULL,
      fat_g numeric(12,3) NULL,
      sodium_mg numeric(14,3) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rcp_item_nutrition_ref CHECK (ref_qty > 0)
    );

    CREATE TABLE ${S}.rcp_version_allergen_overrides (
      version_id uuid PRIMARY KEY REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE CASCADE,
      allergens text[] NOT NULL DEFAULT '{}',
      reason varchar(500) NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${S}.rcp_version_nutrition (
      version_id uuid PRIMARY KEY REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE CASCADE,
      calories numeric(12,3) NULL,
      protein_g numeric(12,3) NULL,
      carbs_g numeric(12,3) NULL,
      fat_g numeric(12,3) NULL,
      sodium_mg numeric(14,3) NULL,
      computed_method varchar(10) NOT NULL DEFAULT 'manual',
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_rcp_version_nutrition_method CHECK (computed_method = 'manual')
    );

    CREATE TABLE ${S}.rcp_allergen_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      recipe_id uuid NOT NULL REFERENCES ${S}.rcp_recipes(id) ON DELETE CASCADE,
      version_id uuid NULL REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE SET NULL,
      action varchar(40) NOT NULL,
      reason varchar(500) NULL,
      actor_user_id uuid NULL,
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_rcp_allergen_audit_recipe ON ${S}.rcp_allergen_audit (recipe_id, created_at DESC);

    /* ------------------------------- quality ------------------------------ */
    CREATE TABLE ${S}.qlt_dish_meal_groups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      menu_item_id uuid NOT NULL REFERENCES ${S}.mnu_items(id) ON DELETE RESTRICT,
      recipe_version_id uuid NOT NULL REFERENCES ${S}.rcp_recipe_versions(id) ON DELETE RESTRICT,
      portions numeric(10,2) NOT NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_dish_group_portions CHECK (portions > 0)
    );
    CREATE INDEX ix_qlt_dish_group_branch ON ${S}.qlt_dish_meal_groups (branch_id, created_at DESC);

    ALTER TABLE ${S}.qlt_staff_meals
      ADD COLUMN dish_group_id uuid NULL REFERENCES ${S}.qlt_dish_meal_groups(id) ON DELETE RESTRICT;
    CREATE INDEX ix_qlt_meals_dish_group ON ${S}.qlt_staff_meals (dish_group_id) WHERE dish_group_id IS NOT NULL;

    CREATE TABLE ${S}.qlt_compliance_schedules (
      branch_id uuid PRIMARY KEY REFERENCES ${S}.branches(id) ON DELETE CASCADE,
      checks_per_week integer NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      last_reminder_on date NULL,
      updated_by uuid NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_qlt_compliance_sched CHECK (checks_per_week BETWEEN 0 AND 100)
    );

    INSERT INTO ${S}.qlt_alert_rules (event_type, name_ar, name_en, severity, escalate_after_minutes)
    VALUES ('compliance_check_due', 'فحص التزام بالوصفة مستحق', 'Recipe compliance check due', 'info', NULL)
    ON CONFLICT (event_type) DO NOTHING;
  `);

  /* the runtime role needs USAGE on the new sequence (same pattern as banking) */
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT tp.grantee AS grantee
          FROM information_schema.table_privileges tp
         WHERE tp.table_schema = 'app'
           AND tp.table_name = 'bnk_account_transfers'
           AND tp.privilege_type = 'INSERT'
           AND tp.grantee <> current_user
      LOOP
        IF r.grantee = 'PUBLIC' THEN
          EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE app.bnk_transfer_number_seq TO PUBLIC';
        ELSE
          EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE app.bnk_transfer_number_seq TO %I', r.grantee);
        END IF;
      END LOOP;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DELETE FROM ${S}.qlt_alert_instances WHERE event_type = 'compliance_check_due';
    DELETE FROM ${S}.qlt_alert_rules WHERE event_type = 'compliance_check_due';
    DROP TABLE IF EXISTS ${S}.qlt_compliance_schedules;
    DROP INDEX IF EXISTS ${S}.ix_qlt_meals_dish_group;
    ALTER TABLE ${S}.qlt_staff_meals DROP COLUMN IF EXISTS dish_group_id;
    DROP TABLE IF EXISTS ${S}.qlt_dish_meal_groups;

    DROP TABLE IF EXISTS ${S}.rcp_allergen_audit;
    DROP TABLE IF EXISTS ${S}.rcp_version_nutrition;
    DROP TABLE IF EXISTS ${S}.rcp_version_allergen_overrides;
    DROP TABLE IF EXISTS ${S}.rcp_item_nutrition;
    DROP TABLE IF EXISTS ${S}.rcp_item_allergens;

    DROP TABLE IF EXISTS ${S}.drc_social_identities;
    DROP TABLE IF EXISTS ${S}.drc_status_push;
    DROP TABLE IF EXISTS ${S}.drc_push_log;
    DROP TABLE IF EXISTS ${S}.drc_device_tokens;
    DROP TABLE IF EXISTS ${S}.drc_pos_settlements;
    DROP TABLE IF EXISTS ${S}.drc_cart_combos;
    ALTER TABLE ${S}.drc_order_lines DROP COLUMN IF EXISTS combo_id;

    DROP TABLE IF EXISTS ${S}.geo_payment_providers;
    DROP TABLE IF EXISTS ${S}.geo_country_pack_versions;
    DROP TABLE IF EXISTS ${S}.geo_country_packs;

    DROP TABLE IF EXISTS ${S}.chq_alert_log;
    DROP TABLE IF EXISTS ${S}.chq_alert_config;
    DROP INDEX IF EXISTS ${S}.ix_chq_due_open;
    DROP INDEX IF EXISTS ${S}.ix_chq_replaces;
    UPDATE ${S}.chq_issued_cheques SET status = 'pending' WHERE status = 'deposited';
    UPDATE ${S}.chq_issued_cheques SET status = 'cancelled' WHERE status = 'bounced';
    ALTER TABLE ${S}.chq_issued_cheques
      DROP COLUMN IF EXISTS replace_note,
      DROP COLUMN IF EXISTS replaced_by_cheque_id,
      DROP COLUMN IF EXISTS replaces_cheque_id,
      DROP COLUMN IF EXISTS bounce_entry_id,
      DROP COLUMN IF EXISTS bounced_by,
      DROP COLUMN IF EXISTS bounced_at,
      DROP COLUMN IF EXISTS bounced_note,
      DROP COLUMN IF EXISTS bounced_reason_code,
      DROP COLUMN IF EXISTS presented_on;
    ALTER TABLE ${S}.chq_issued_cheques DROP CONSTRAINT IF EXISTS ck_chq_status;
    ALTER TABLE ${S}.chq_issued_cheques
      ADD CONSTRAINT ck_chq_status CHECK (status IN ('pending','cleared','cancelled'));
    ALTER TABLE ${S}.bnk_statement_imports DROP CONSTRAINT IF EXISTS ck_bnk_import_format;
    ALTER TABLE ${S}.bnk_statement_imports
      ADD CONSTRAINT ck_bnk_import_format CHECK (file_format IN ('csv','mt940')) NOT VALID;
    DROP TABLE IF EXISTS ${S}.bnk_account_transfers;
    DROP SEQUENCE IF EXISTS ${S}.bnk_transfer_number_seq;
  `);
}

import type { Knex } from 'knex';

const S = 'app';

/*
 * D1_DLV (2026-11-05) — delivery operations and platform settlement.
 *
 * Internal delivery orders (state machine, promise/SLA, dispatch, trips,
 * attempts, driver cash), platform inbound orders (webhook / manual),
 * statements, three-way reconciliation, disputes, settlement cycles with
 * their journal entries, bank receipt allocation, tax invoice requests.
 * Money NUMERIC(18,4). Nothing financial is ever deleted: rows are voided.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${S}.dlv_ops_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      grace_minutes integer NOT NULL DEFAULT 5,
      safety_margin_minutes integer NOT NULL DEFAULT 3,
      default_prep_minutes integer NOT NULL DEFAULT 12,
      default_eta_minutes integer NOT NULL DEFAULT 30,
      max_attempts integer NOT NULL DEFAULT 2,
      cash_tolerance numeric(18,4) NOT NULL DEFAULT 1,
      rounding_tolerance numeric(18,4) NOT NULL DEFAULT 0.05,
      dispute_approval_threshold numeric(18,4) NOT NULL DEFAULT 50,
      batch_radius_m integer NOT NULL DEFAULT 1500,
      batch_window_minutes integer NOT NULL DEFAULT 15,
      allow_early_dispatch boolean NOT NULL DEFAULT false,
      dispatch_mode varchar(10) NOT NULL DEFAULT 'manual',
      platform_accept_timeout_seconds integer NOT NULL DEFAULT 180,
      weekend_days smallint[] NOT NULL DEFAULT '{5,6}',
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_dlv_ops_single CHECK (id = 1),
      CONSTRAINT ck_dlv_ops_mode CHECK (dispatch_mode IN ('manual','assisted'))
    );
    INSERT INTO ${S}.dlv_ops_settings (id) VALUES (1);

    CREATE TABLE ${S}.dlv_holidays (
      holiday_date date PRIMARY KEY,
      name varchar(150) NOT NULL
    );

    CREATE SEQUENCE ${S}.dlv_order_no_seq;
    CREATE SEQUENCE ${S}.dlv_cycle_no_seq;

    /* ------------------------- internal orders ------------------------- */
    CREATE TABLE ${S}.dlv_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_no varchar(20) NOT NULL,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      pos_order_id uuid NULL REFERENCES ${S}.pos_orders(id) ON DELETE RESTRICT,
      customer_id uuid NULL REFERENCES ${S}.crm_customers(id) ON DELETE RESTRICT,
      address_id uuid NULL REFERENCES ${S}.crm_customer_addresses(id) ON DELETE SET NULL,
      source varchar(20) NOT NULL DEFAULT 'pos',
      recipient_name varchar(150) NOT NULL,
      recipient_phone varchar(30) NOT NULL,
      address jsonb NOT NULL,
      latitude numeric(10,7) NULL,
      longitude numeric(10,7) NULL,
      zone_id uuid NULL REFERENCES ${S}.dlv_zones(id) ON DELETE RESTRICT,
      zone_name varchar(150) NULL,
      currency_code varchar(3) NOT NULL,
      subtotal numeric(18,4) NOT NULL DEFAULT 0,
      delivery_fee numeric(18,4) NOT NULL DEFAULT 0,
      discount_total numeric(18,4) NOT NULL DEFAULT 0,
      total_amount numeric(18,4) NOT NULL DEFAULT 0,
      payment_mode varchar(20) NOT NULL DEFAULT 'cod_cash',
      cash_to_collect numeric(18,4) NOT NULL DEFAULT 0,
      cash_collected numeric(18,4) NULL,
      status varchar(24) NOT NULL DEFAULT 'new',
      notes varchar(500) NULL,
      confirmed_at timestamptz NULL,
      promised_at timestamptz NULL,
      original_promised_at timestamptz NULL,
      promise_adjust_reason varchar(300) NULL,
      preparing_at timestamptz NULL,
      ready_at timestamptz NULL,
      assigned_at timestamptz NULL,
      picked_up_at timestamptz NULL,
      out_for_delivery_at timestamptz NULL,
      delivered_at timestamptz NULL,
      closed_at timestamptz NULL,
      driver_id uuid NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      trip_id uuid NULL,
      attempt_no integer NOT NULL DEFAULT 1,
      failure_reason varchar(40) NULL,
      return_disposition jsonb NULL,
      sla_status varchar(10) NULL,
      delay_minutes integer NULL,
      is_late boolean NOT NULL DEFAULT false,
      rejected_by_driver boolean NOT NULL DEFAULT false,
      address_change_reason varchar(300) NULL,
      version integer NOT NULL DEFAULT 1,
      idempotency_key varchar(100) NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_dlv_orders_status CHECK (status IN
        ('new','confirmed','preparing','ready_for_dispatch','assigned','picked_up',
         'out_for_delivery','delivered','failed_delivery','returned','cancelled')),
      CONSTRAINT ck_dlv_orders_source CHECK (source IN
        ('pos','call_center','mobile_app','kiosk','website')),
      CONSTRAINT ck_dlv_orders_pay CHECK (payment_mode IN ('cod_cash','prepaid','card_on_delivery')),
      CONSTRAINT ck_dlv_orders_amounts CHECK (subtotal >= 0 AND delivery_fee >= 0
        AND discount_total >= 0 AND total_amount >= 0 AND cash_to_collect >= 0),
      CONSTRAINT ck_dlv_orders_sla CHECK (sla_status IS NULL OR sla_status IN ('on_time','late'))
    );
    CREATE UNIQUE INDEX ux_dlv_orders_no ON ${S}.dlv_orders (order_no);
    CREATE UNIQUE INDEX ux_dlv_orders_pos ON ${S}.dlv_orders (pos_order_id) WHERE pos_order_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_dlv_orders_idem ON ${S}.dlv_orders (idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX ix_dlv_orders_board ON ${S}.dlv_orders (branch_id, status, created_at);
    CREATE INDEX ix_dlv_orders_driver ON ${S}.dlv_orders (driver_id, status);

    CREATE TABLE ${S}.dlv_order_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.dlv_orders(id) ON DELETE RESTRICT,
      from_status varchar(24) NULL,
      to_status varchar(24) NOT NULL,
      actor_user_id uuid NULL,
      channel varchar(20) NOT NULL DEFAULT 'web',
      reason varchar(300) NULL,
      latitude numeric(10,7) NULL,
      longitude numeric(10,7) NULL,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      recorded_at timestamptz NOT NULL DEFAULT now(),
      sync_lag_seconds integer NOT NULL DEFAULT 0
    );
    CREATE INDEX ix_dlv_order_history_order ON ${S}.dlv_order_history (order_id, occurred_at);

    CREATE TABLE ${S}.dlv_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.dlv_orders(id) ON DELETE RESTRICT,
      attempt_no integer NOT NULL,
      driver_id uuid NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      reason_code varchar(40) NOT NULL,
      note varchar(500) NULL,
      latitude numeric(10,7) NULL,
      longitude numeric(10,7) NULL,
      decision varchar(20) NULL,
      decided_by uuid NULL,
      decided_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_attempts_reason CHECK (reason_code IN
        ('customer_unreachable','wrong_address','customer_refused','payment_refused',
         'order_damaged','driver_accident','security_denied_entry','other')),
      CONSTRAINT ck_dlv_attempts_decision CHECK (decision IS NULL OR decision IN
        ('retry','return_to_store','cancel'))
    );
    CREATE INDEX ix_dlv_attempts_order ON ${S}.dlv_attempts (order_id, attempt_no);

    CREATE TABLE ${S}.dlv_trips (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      driver_id uuid NOT NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      status varchar(12) NOT NULL DEFAULT 'open',
      stop_order jsonb NOT NULL DEFAULT '[]',
      est_distance_m integer NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz NULL,
      CONSTRAINT ck_dlv_trips_status CHECK (status IN ('open','closed'))
    );

    CREATE TABLE ${S}.dlv_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.dlv_orders(id) ON DELETE RESTRICT,
      driver_id uuid NOT NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      trip_id uuid NULL REFERENCES ${S}.dlv_trips(id) ON DELETE SET NULL,
      status varchar(12) NOT NULL DEFAULT 'active',
      assigned_by uuid NOT NULL,
      assigned_at timestamptz NOT NULL DEFAULT now(),
      rejected_at timestamptz NULL,
      reject_reason varchar(300) NULL,
      released_at timestamptz NULL,
      CONSTRAINT ck_dlv_assign_status CHECK (status IN ('active','rejected','released','done'))
    );
    CREATE UNIQUE INDEX ux_dlv_assign_active ON ${S}.dlv_assignments (order_id) WHERE status = 'active';
    CREATE INDEX ix_dlv_assign_driver ON ${S}.dlv_assignments (driver_id, status);

    /* ------------------------- driver cash ------------------------- */
    CREATE TABLE ${S}.dlv_driver_settlements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id uuid NOT NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      float_total numeric(18,4) NOT NULL DEFAULT 0,
      collected_total numeric(18,4) NOT NULL DEFAULT 0,
      expected_amount numeric(18,4) NOT NULL,
      handed_over numeric(18,4) NOT NULL,
      variance numeric(18,4) NOT NULL,
      variance_reason varchar(300) NULL,
      approved_by uuid NULL,
      journal_entry_id uuid NULL,
      idempotency_key varchar(100) NULL,
      reversed_by uuid NULL,
      reverses_id uuid NULL REFERENCES ${S}.dlv_driver_settlements(id),
      settled_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      note varchar(300) NULL
    );
    CREATE UNIQUE INDEX ux_dlv_dset_idem ON ${S}.dlv_driver_settlements (idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE INDEX ix_dlv_dset_driver ON ${S}.dlv_driver_settlements (driver_id, business_date);

    CREATE TABLE ${S}.dlv_driver_cash_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id uuid NOT NULL REFERENCES ${S}.dlv_drivers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      movement_type varchar(16) NOT NULL,
      amount numeric(18,4) NOT NULL,
      order_id uuid NULL REFERENCES ${S}.dlv_orders(id) ON DELETE RESTRICT,
      business_date date NOT NULL,
      settlement_id uuid NULL REFERENCES ${S}.dlv_driver_settlements(id) ON DELETE RESTRICT,
      note varchar(300) NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_cash_type CHECK (movement_type IN ('float_out','collected','returned_cash','float_back')),
      CONSTRAINT ck_dlv_cash_amount CHECK (amount > 0)
    );
    CREATE UNIQUE INDEX ux_dlv_cash_order ON ${S}.dlv_driver_cash_movements (order_id, movement_type)
      WHERE order_id IS NOT NULL;
    CREATE INDEX ix_dlv_cash_open ON ${S}.dlv_driver_cash_movements (driver_id, branch_id)
      WHERE settlement_id IS NULL;

    /* ------------------------- platform inbound ------------------------- */
    CREATE TABLE ${S}.dlv_webhook_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      event_key varchar(150) NOT NULL,
      event_type varchar(40) NULL,
      signature_valid boolean NOT NULL,
      payload jsonb NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'received',
      result jsonb NULL,
      error varchar(500) NULL,
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      processed_at timestamptz NULL,
      CONSTRAINT ck_dlv_webhook_status CHECK (status IN ('received','processed','failed','dead_letter','rejected')),
      CONSTRAINT ux_dlv_webhook_event UNIQUE (provider_id, event_key)
    );

    CREATE TABLE ${S}.dlv_platform_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      external_order_id varchar(100) NOT NULL,
      external_store_id varchar(100) NULL,
      ingestion_mode varchar(10) NOT NULL,
      order_type varchar(10) NOT NULL DEFAULT 'delivery',
      status varchar(24) NOT NULL DEFAULT 'pending_acceptance',
      collection_mode varchar(30) NOT NULL DEFAULT 'provider_collects',
      currency_code varchar(3) NOT NULL,
      business_date date NOT NULL,
      placed_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      accept_deadline timestamptz NULL,
      accepted_at timestamptz NULL,
      accepted_by uuid NULL,
      prep_minutes integer NULL,
      ready_by timestamptz NULL,
      reject_reason varchar(40) NULL,
      reject_note varchar(300) NULL,
      customer_name varchar(150) NULL,
      customer_phone varchar(30) NULL,
      address_text varchar(500) NULL,
      items_total numeric(18,4) NOT NULL,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      delivery_fee numeric(18,4) NOT NULL DEFAULT 0,
      discount_total numeric(18,4) NOT NULL DEFAULT 0,
      promo_campaign_code varchar(60) NULL,
      commission_amount numeric(18,4) NOT NULL DEFAULT 0,
      commission_tax numeric(18,4) NOT NULL DEFAULT 0,
      promo_share numeric(18,4) NOT NULL DEFAULT 0,
      other_fee_share numeric(18,4) NOT NULL DEFAULT 0,
      expected_net_payout numeric(18,4) NOT NULL DEFAULT 0,
      breakdown jsonb NULL,
      unmapped_lines integer NOT NULL DEFAULT 0,
      price_mismatch_lines integer NOT NULL DEFAULT 0,
      stock_effect varchar(20) NOT NULL DEFAULT 'none',
      cancel_stage varchar(24) NULL,
      cancel_party varchar(12) NULL,
      cancel_reason varchar(300) NULL,
      cancelled_at timestamptz NULL,
      post_delivery_dispute boolean NOT NULL DEFAULT false,
      delivered_at timestamptz NULL,
      revenue_je_id uuid NULL,
      revenue_post_error varchar(300) NULL,
      settlement_status varchar(12) NOT NULL DEFAULT 'open',
      payload jsonb NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_dlv_po_status CHECK (status IN
        ('pending_acceptance','confirmed','preparing','ready','picked_up','delivered',
         'rejected','cancelled','expired')),
      CONSTRAINT ck_dlv_po_ingest CHECK (ingestion_mode IN ('webhook','manual')),
      CONSTRAINT ck_dlv_po_type CHECK (order_type IN ('delivery','pickup')),
      CONSTRAINT ck_dlv_po_settle CHECK (settlement_status IN ('open','matched','disputed','settled','void')),
      CONSTRAINT ck_dlv_po_stock CHECK (stock_effect IN ('none','consumed','returned','kept_as_waste'))
    );
    CREATE UNIQUE INDEX ux_dlv_po_external ON ${S}.dlv_platform_orders (provider_id, external_order_id);
    CREATE INDEX ix_dlv_po_branch ON ${S}.dlv_platform_orders (branch_id, status, business_date);
    CREATE INDEX ix_dlv_po_provider_date ON ${S}.dlv_platform_orders (provider_id, business_date);

    CREATE TABLE ${S}.dlv_platform_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      external_code varchar(100) NOT NULL,
      name varchar(200) NOT NULL,
      quantity numeric(18,4) NOT NULL,
      unit_price numeric(18,4) NOT NULL,
      line_total numeric(18,4) NOT NULL,
      list_price numeric(18,4) NULL,
      price_mismatch boolean NOT NULL DEFAULT false,
      mapped boolean NOT NULL DEFAULT false,
      mapping_id uuid NULL,
      menu_items jsonb NULL,
      CONSTRAINT ux_dlv_pol_no UNIQUE (order_id, line_no),
      CONSTRAINT ck_dlv_pol_qty CHECK (quantity > 0 AND unit_price >= 0)
    );

    CREATE TABLE ${S}.dlv_platform_order_stock (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE CASCADE,
      movement_id uuid NOT NULL,
      inventory_item_id uuid NOT NULL,
      qty numeric(18,4) NOT NULL,
      reversed_movement_id uuid NULL,
      reversed_at timestamptz NULL
    );
    CREATE INDEX ix_dlv_pos_order ON ${S}.dlv_platform_order_stock (order_id);

    /* ------------------------- statements ------------------------- */
    CREATE TABLE ${S}.dlv_statement_templates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      name varchar(100) NOT NULL,
      delimiter varchar(2) NOT NULL DEFAULT ',',
      column_map jsonb NOT NULL,
      is_default boolean NOT NULL DEFAULT false,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_dlv_stmt_tpl UNIQUE (provider_id, name)
    );

    CREATE TABLE ${S}.dlv_cycles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      cycle_no varchar(20) NOT NULL,
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      period_from date NOT NULL,
      period_to date NOT NULL,
      currency_code varchar(3) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'open',
      collection_status varchar(16) NOT NULL DEFAULT 'unpaid',
      gross_total numeric(18,4) NOT NULL DEFAULT 0,
      commission_total numeric(18,4) NOT NULL DEFAULT 0,
      tax_total numeric(18,4) NOT NULL DEFAULT 0,
      promo_total numeric(18,4) NOT NULL DEFAULT 0,
      other_total numeric(18,4) NOT NULL DEFAULT 0,
      net_receivable numeric(18,4) NOT NULL DEFAULT 0,
      allocated_total numeric(18,4) NOT NULL DEFAULT 0,
      residual_written_off numeric(18,4) NOT NULL DEFAULT 0,
      due_date date NULL,
      journal_entry_id uuid NULL,
      posted_at timestamptz NULL,
      posted_by uuid NULL,
      post_idempotency_key varchar(100) NULL,
      reversed_entry_id uuid NULL,
      closed_at timestamptz NULL,
      closed_by uuid NULL,
      checklist jsonb NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_cycles_status CHECK (status IN ('open','posted','closed','voided')),
      CONSTRAINT ck_dlv_cycles_coll CHECK (collection_status IN ('unpaid','partially_paid','paid')),
      CONSTRAINT ck_dlv_cycles_period CHECK (period_to >= period_from)
    );
    CREATE UNIQUE INDEX ux_dlv_cycles_no ON ${S}.dlv_cycles (cycle_no);
    CREATE UNIQUE INDEX ux_dlv_cycles_period ON ${S}.dlv_cycles (provider_id, branch_id, period_from, period_to)
      WHERE status <> 'voided';

    CREATE TABLE ${S}.dlv_statements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      cycle_id uuid NULL REFERENCES ${S}.dlv_cycles(id) ON DELETE SET NULL,
      period_from date NOT NULL,
      period_to date NOT NULL,
      source varchar(10) NOT NULL DEFAULT 'csv',
      file_name varchar(200) NULL,
      file_hash char(64) NOT NULL,
      currency_code varchar(3) NOT NULL,
      declared_payout numeric(18,4) NULL,
      lines_net_total numeric(18,4) NOT NULL DEFAULT 0,
      balance_diff numeric(18,4) NULL,
      is_balanced boolean NOT NULL DEFAULT true,
      line_count integer NOT NULL DEFAULT 0,
      status varchar(12) NOT NULL DEFAULT 'imported',
      match_rate numeric(7,4) NULL,
      reconciled_at timestamptz NULL,
      imported_by uuid NOT NULL,
      imported_at timestamptz NOT NULL DEFAULT now(),
      voided_at timestamptz NULL,
      CONSTRAINT ck_dlv_stmt_status CHECK (status IN ('imported','reconciled','voided')),
      CONSTRAINT ck_dlv_stmt_source CHECK (source IN ('csv','manual')),
      CONSTRAINT ck_dlv_stmt_period CHECK (period_to >= period_from)
    );
    CREATE UNIQUE INDEX ux_dlv_stmt_file ON ${S}.dlv_statements
      (provider_id, branch_id, period_from, period_to, file_hash) WHERE voided_at IS NULL;

    CREATE TABLE ${S}.dlv_statement_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      statement_id uuid NOT NULL REFERENCES ${S}.dlv_statements(id) ON DELETE CASCADE,
      line_no integer NOT NULL,
      line_type varchar(12) NOT NULL DEFAULT 'order',
      external_order_id varchar(100) NULL,
      line_date date NULL,
      gross_amount numeric(18,4) NOT NULL DEFAULT 0,
      commission_amount numeric(18,4) NOT NULL DEFAULT 0,
      commission_tax numeric(18,4) NOT NULL DEFAULT 0,
      promo_amount numeric(18,4) NOT NULL DEFAULT 0,
      fee_amount numeric(18,4) NOT NULL DEFAULT 0,
      net_amount numeric(18,4) NOT NULL,
      raw jsonb NULL,
      platform_order_id uuid NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE SET NULL,
      match_status varchar(12) NOT NULL DEFAULT 'pending',
      classification varchar(30) NULL,
      CONSTRAINT ux_dlv_sl_no UNIQUE (statement_id, line_no),
      CONSTRAINT ck_dlv_sl_type CHECK (line_type IN ('order','adjustment','refund','fee','bonus','payout')),
      CONSTRAINT ck_dlv_sl_match CHECK (match_status IN
        ('pending','matched','diff','disputed','accepted','written_off','excluded'))
    );
    CREATE INDEX ix_dlv_sl_order ON ${S}.dlv_statement_lines (external_order_id);

    CREATE TABLE ${S}.dlv_recon_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      statement_id uuid NULL REFERENCES ${S}.dlv_statements(id) ON DELETE CASCADE,
      statement_line_id uuid NULL REFERENCES ${S}.dlv_statement_lines(id) ON DELETE CASCADE,
      platform_order_id uuid NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE SET NULL,
      external_order_id varchar(100) NULL,
      diff_type varchar(30) NOT NULL,
      expected_amount numeric(18,4) NOT NULL DEFAULT 0,
      actual_amount numeric(18,4) NOT NULL DEFAULT 0,
      diff_amount numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(14) NOT NULL DEFAULT 'open',
      escalation_level smallint NOT NULL DEFAULT 0,
      escalated_by uuid NULL,
      escalated_at timestamptz NULL,
      resolution varchar(30) NULL,
      resolution_note varchar(500) NULL,
      resolved_by uuid NULL,
      resolved_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_ri_type CHECK (diff_type IN
        ('unknown_order','missing_from_statement','amount_mismatch','commission_variance',
         'promo_share_variance','tax_variance','cancelled_but_charged','duplicate_line',
         'unclassified_adjustment','post_delivery_cancel','payout_difference','net_unexplained')),
      CONSTRAINT ck_dlv_ri_status CHECK (status IN
        ('open','escalated','disputed','accepted','written_off','corrected','dismissed'))
    );
    CREATE INDEX ix_dlv_ri_statement ON ${S}.dlv_recon_items (statement_id, status);
    CREATE INDEX ix_dlv_ri_provider ON ${S}.dlv_recon_items (provider_id, status);

    CREATE TABLE ${S}.dlv_disputes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      recon_item_id uuid NOT NULL REFERENCES ${S}.dlv_recon_items(id) ON DELETE RESTRICT,
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      kind varchar(16) NOT NULL DEFAULT 'platform',
      pending_resolution varchar(60) NULL,
      reason varchar(500) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'open',
      requires_approval boolean NOT NULL DEFAULT false,
      requested_by uuid NOT NULL,
      approver_id uuid NULL,
      decided_at timestamptz NULL,
      decision_note varchar(300) NULL,
      provider_ref varchar(100) NULL,
      outcome_amount numeric(18,4) NULL,
      closed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_disp_status CHECK (status IN
        ('open','pending_approval','approved','rejected','submitted','won','lost','written_off','cancelled')),
      CONSTRAINT ck_dlv_disp_kind CHECK (kind IN ('platform','approval'))
    );
    CREATE INDEX ix_dlv_disp_provider ON ${S}.dlv_disputes (provider_id, status);

    CREATE TABLE ${S}.dlv_payouts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      bank_statement_line_id uuid NULL REFERENCES ${S}.bnk_statement_lines(id) ON DELETE RESTRICT,
      bank_account_id uuid NULL REFERENCES ${S}.bnk_bank_accounts(id) ON DELETE RESTRICT,
      received_date date NOT NULL,
      amount numeric(18,4) NOT NULL,
      reference varchar(120) NULL,
      currency_code varchar(3) NOT NULL,
      voided_at timestamptz NULL,
      voided_by uuid NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_payout_amount CHECK (amount > 0)
    );
    CREATE UNIQUE INDEX ux_dlv_payout_bank ON ${S}.dlv_payouts (bank_statement_line_id)
      WHERE bank_statement_line_id IS NOT NULL AND voided_at IS NULL;

    CREATE TABLE ${S}.dlv_payout_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      payout_id uuid NULL REFERENCES ${S}.dlv_payouts(id) ON DELETE RESTRICT,
      cycle_id uuid NOT NULL REFERENCES ${S}.dlv_cycles(id) ON DELETE RESTRICT,
      amount numeric(18,4) NOT NULL,
      alloc_type varchar(14) NOT NULL DEFAULT 'receipt',
      classification varchar(30) NULL,
      journal_entry_id uuid NULL,
      voided_at timestamptz NULL,
      voided_by uuid NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_alloc_amount CHECK (amount > 0),
      CONSTRAINT ck_dlv_alloc_type CHECK (alloc_type IN ('receipt','residual'))
    );
    CREATE INDEX ix_dlv_alloc_cycle ON ${S}.dlv_payout_allocations (cycle_id) WHERE voided_at IS NULL;

    /* ------------------------- tax invoicing ------------------------- */
    CREATE TABLE ${S}.dlv_provider_tax_roles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE CASCADE,
      country_code varchar(2) NOT NULL DEFAULT 'JO',
      role varchar(16) NOT NULL,
      effective_from date NOT NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_dlv_tr_role CHECK (role IN ('agent','reseller','none')),
      CONSTRAINT ux_dlv_tr UNIQUE (provider_id, country_code, effective_from)
    );

    CREATE TABLE ${S}.dlv_tax_invoices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      platform_order_id uuid NOT NULL REFERENCES ${S}.dlv_platform_orders(id) ON DELETE RESTRICT,
      provider_id uuid NOT NULL REFERENCES ${S}.dlv_providers(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${S}.branches(id) ON DELETE RESTRICT,
      role varchar(16) NOT NULL,
      recipient varchar(10) NOT NULL,
      basis varchar(6) NOT NULL,
      amount numeric(18,4) NOT NULL,
      tax_amount numeric(18,4) NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL DEFAULT 'pending',
      document_ref varchar(100) NULL,
      attempts integer NOT NULL DEFAULT 0,
      last_error varchar(500) NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NULL,
      CONSTRAINT ck_dlv_ti_status CHECK (status IN
        ('pending','submitted','accepted','rejected','submission_failed','not_required')),
      CONSTRAINT ck_dlv_ti_recipient CHECK (recipient IN ('consumer','platform')),
      CONSTRAINT ck_dlv_ti_basis CHECK (basis IN ('gross','net')),
      CONSTRAINT ux_dlv_ti_order UNIQUE (platform_order_id)
    );
  `);

  /* the app role needs USAGE on the new sequences (same pattern as 20261103130000) */
  await knex.raw(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT DISTINCT sn.nspname AS seq_schema, s.relname AS seq_name, tp.grantee AS grantee
          FROM pg_class s
          JOIN pg_namespace sn ON sn.oid = s.relnamespace
          JOIN information_schema.table_privileges tp
            ON tp.table_schema = 'app' AND tp.table_name = 'dlv_orders'
           AND tp.privilege_type = 'INSERT'
         WHERE s.relkind = 'S' AND sn.nspname = 'app'
           AND s.relname IN ('dlv_order_no_seq', 'dlv_cycle_no_seq')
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
    DROP TABLE IF EXISTS ${S}.dlv_tax_invoices;
    DROP TABLE IF EXISTS ${S}.dlv_provider_tax_roles;
    DROP TABLE IF EXISTS ${S}.dlv_payout_allocations;
    DROP TABLE IF EXISTS ${S}.dlv_payouts;
    DROP TABLE IF EXISTS ${S}.dlv_disputes;
    DROP TABLE IF EXISTS ${S}.dlv_recon_items;
    DROP TABLE IF EXISTS ${S}.dlv_statement_lines;
    DROP TABLE IF EXISTS ${S}.dlv_statements;
    DROP TABLE IF EXISTS ${S}.dlv_cycles;
    DROP TABLE IF EXISTS ${S}.dlv_statement_templates;
    DROP TABLE IF EXISTS ${S}.dlv_platform_order_stock;
    DROP TABLE IF EXISTS ${S}.dlv_platform_order_lines;
    DROP TABLE IF EXISTS ${S}.dlv_platform_orders;
    DROP TABLE IF EXISTS ${S}.dlv_webhook_events;
    DROP TABLE IF EXISTS ${S}.dlv_driver_cash_movements;
    DROP TABLE IF EXISTS ${S}.dlv_driver_settlements;
    DROP TABLE IF EXISTS ${S}.dlv_assignments;
    DROP TABLE IF EXISTS ${S}.dlv_trips;
    DROP TABLE IF EXISTS ${S}.dlv_attempts;
    DROP TABLE IF EXISTS ${S}.dlv_order_history;
    DROP TABLE IF EXISTS ${S}.dlv_orders;
    DROP SEQUENCE IF EXISTS ${S}.dlv_cycle_no_seq;
    DROP SEQUENCE IF EXISTS ${S}.dlv_order_no_seq;
    DROP TABLE IF EXISTS ${S}.dlv_holidays;
    DROP TABLE IF EXISTS ${S}.dlv_ops_settings;
  `);
}

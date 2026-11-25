import type { Knex } from 'knex';

import { namesForCode } from '../../modules/accounting/chart-names.i18n';

const APP = 'app';

/*
 * LOY — loyalty points + gift cards (team-lead decisions 2026-11-02).
 *
 * - No new member entity: crm_customers gets loyalty_enrolled.
 * - The points ledger (loy_point_transactions) is append-only and separate
 *   from the CRM wallet. Every earn is a lot (FIFO by expiry); balances
 *   are recomputable from the ledger.
 * - Rules (rates, point value, limits, expiry) are effective-dated in
 *   loy_settings_history; loy_settings keeps what is chosen once.
 * - Tiers are the CRM VIP tiers (earn_multiplier added).
 * - Gift cards: types, batches, cards and an append-only card ledger.
 * - Accounting: four new system accounts per book (backfilled below).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.crm_customers
      ADD COLUMN loyalty_enrolled boolean NOT NULL DEFAULT false,
      ADD COLUMN loyalty_enrolled_at timestamptz,
      ADD COLUMN loyalty_enrolled_by uuid,
      ADD COLUMN loyalty_consent_channel varchar(20),
      ADD COLUMN loyalty_unenrolled_at timestamptz;
    CREATE INDEX ix_crm_customers_loyalty ON ${APP}.crm_customers (loyalty_enrolled)
      WHERE loyalty_enrolled;

    ALTER TABLE ${APP}.crm_vip_tiers
      ADD COLUMN earn_multiplier numeric(6,3) NOT NULL DEFAULT 1,
      ADD CONSTRAINT ck_crm_vip_tiers_multiplier
        CHECK (earn_multiplier >= 0 AND earn_multiplier <= 10);

    /* chosen once / not versioned */
    CREATE TABLE ${APP}.loy_settings (
      id smallint PRIMARY KEY DEFAULT 1,
      balance_scope varchar(12) NOT NULL DEFAULT 'unified',
      accounting_method varchar(10) NOT NULL DEFAULT 'deferred',
      locked_at timestamptz,
      gc_min_validity_months integer NOT NULL DEFAULT 12,
      gc_breakage_enabled boolean NOT NULL DEFAULT false,
      gc_cash_refund_threshold numeric(18,4) NOT NULL DEFAULT 0,
      updated_at timestamptz,
      updated_by uuid,
      CONSTRAINT ck_loy_settings_single CHECK (id = 1),
      CONSTRAINT ck_loy_settings_scope CHECK (balance_scope IN ('unified','per_branch')),
      CONSTRAINT ck_loy_settings_method CHECK (accounting_method IN ('deferred','simple')),
      CONSTRAINT ck_loy_settings_gc_validity CHECK (gc_min_validity_months BETWEEN 0 AND 120),
      CONSTRAINT ck_loy_settings_gc_refund CHECK (gc_cash_refund_threshold >= 0)
    );
    INSERT INTO ${APP}.loy_settings (id) VALUES (1);

    /* effective-dated rules: the row in force is the latest with effective_from <= now */
    CREATE TABLE ${APP}.loy_settings_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      effective_from timestamptz NOT NULL,
      earn_rate numeric(8,3) NOT NULL DEFAULT 1,
      points_per_unit integer NOT NULL DEFAULT 100,
      redeem_multiple integer NOT NULL DEFAULT 1,
      min_redeem_points integer NOT NULL DEFAULT 200,
      max_redeem_pct numeric(5,2) NOT NULL DEFAULT 50,
      expiry_months integer NOT NULL DEFAULT 12,
      reminder_days integer NOT NULL DEFAULT 30,
      daily_cross_branch_cap integer NOT NULL DEFAULT 500,
      manager_adjust_cap integer NOT NULL DEFAULT 500,
      commission_on_redeemed_items boolean NOT NULL DEFAULT false,
      staff_participation boolean NOT NULL DEFAULT false,
      same_day_alert_threshold integer NOT NULL DEFAULT 3,
      revalued_at timestamptz,
      reason text,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_loy_settings_history_from UNIQUE (effective_from),
      CONSTRAINT ck_loy_sh_earn CHECK (earn_rate >= 0 AND earn_rate <= 10),
      CONSTRAINT ck_loy_sh_ppu CHECK (points_per_unit BETWEEN 1 AND 100000),
      CONSTRAINT ck_loy_sh_multiple CHECK (redeem_multiple BETWEEN 1 AND 100000),
      CONSTRAINT ck_loy_sh_min CHECK (min_redeem_points >= 0),
      CONSTRAINT ck_loy_sh_pct CHECK (max_redeem_pct > 0 AND max_redeem_pct <= 100),
      CONSTRAINT ck_loy_sh_expiry CHECK (expiry_months BETWEEN 3 AND 36),
      CONSTRAINT ck_loy_sh_reminder CHECK (reminder_days BETWEEN 0 AND 365),
      CONSTRAINT ck_loy_sh_caps CHECK (daily_cross_branch_cap >= 0 AND manager_adjust_cap >= 0),
      CONSTRAINT ck_loy_sh_alert CHECK (same_day_alert_threshold >= 1)
    );
    INSERT INTO ${APP}.loy_settings_history (effective_from, revalued_at, reason)
      VALUES ('1970-01-01T00:00:00Z', now(), 'Initial defaults');

    /* the program is switched on per branch, after its accounts are mapped */
    CREATE TABLE ${APP}.loy_branch_programs (
      branch_id uuid PRIMARY KEY REFERENCES ${APP}.branches(id),
      enabled boolean NOT NULL DEFAULT false,
      enabled_at timestamptz,
      enabled_by uuid,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${APP}.loy_category_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      category_id uuid NOT NULL REFERENCES ${APP}.mnu_categories(id),
      earn_rate numeric(8,3) NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by uuid,
      updated_at timestamptz,
      CONSTRAINT ck_loy_category_rate CHECK (earn_rate >= 0 AND earn_rate <= 10)
    );
    CREATE UNIQUE INDEX ux_loy_category_rates_active
      ON ${APP}.loy_category_rates (category_id) WHERE is_active;

    /* ------------------------------ ledger ----------------------------- */

    CREATE TABLE ${APP}.loy_point_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      device_id uuid,
      tx_type varchar(12) NOT NULL,
      points integer NOT NULL,
      value_amount numeric(18,4) NOT NULL DEFAULT 0,
      balance_after integer NOT NULL,
      order_id uuid,
      invoice_id uuid,
      refund_id uuid,
      payment_id uuid,
      lot_id uuid,
      reverses_tx_id uuid REFERENCES ${APP}.loy_point_transactions(id),
      idempotency_key varchar(120) NOT NULL,
      journal_entry_id uuid,
      reason text,
      meta jsonb,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_loy_tx_idem UNIQUE (idempotency_key),
      CONSTRAINT ck_loy_tx_type CHECK (
        tx_type IN ('earn','redeem','expire','cancel','adjust','bonus','reversal','restore')
      ),
      CONSTRAINT ck_loy_tx_points CHECK (points <> 0),
      CONSTRAINT ck_loy_tx_sign CHECK (
        (tx_type IN ('earn','bonus','restore') AND points > 0)
        OR (tx_type IN ('redeem','expire','cancel') AND points < 0)
        OR tx_type IN ('adjust','reversal')
      )
    );
    CREATE INDEX ix_loy_tx_customer ON ${APP}.loy_point_transactions (customer_id, created_at DESC);
    CREATE INDEX ix_loy_tx_branch ON ${APP}.loy_point_transactions (branch_id, created_at);
    CREATE INDEX ix_loy_tx_invoice ON ${APP}.loy_point_transactions (invoice_id) WHERE invoice_id IS NOT NULL;
    CREATE INDEX ix_loy_tx_payment ON ${APP}.loy_point_transactions (payment_id) WHERE payment_id IS NOT NULL;
    CREATE INDEX ix_loy_tx_type ON ${APP}.loy_point_transactions (tx_type, created_at);

    CREATE FUNCTION ${APP}.loy_tx_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'loy_point_transactions is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_loy_tx_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.loy_point_transactions
      FOR EACH ROW EXECUTE FUNCTION ${APP}.loy_tx_immutable();

    /* the running balance (can be negative after a refund of spent points) */
    CREATE TABLE ${APP}.loy_balances (
      customer_id uuid PRIMARY KEY REFERENCES ${APP}.crm_customers(id),
      balance integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE ${APP}.loy_point_lots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      earn_tx_id uuid NOT NULL REFERENCES ${APP}.loy_point_transactions(id),
      source varchar(12) NOT NULL,
      earned_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      original_expires_at timestamptz NOT NULL,
      points_original integer NOT NULL,
      points_remaining integer NOT NULL,
      unit_value numeric(18,8) NOT NULL,
      expired_at timestamptz,
      extended_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_loy_lot_source CHECK (source IN ('earn','bonus','adjust')),
      CONSTRAINT ck_loy_lot_points CHECK (
        points_original > 0 AND points_remaining >= 0 AND points_remaining <= points_original
      )
    );
    CREATE INDEX ix_loy_lots_fifo ON ${APP}.loy_point_lots (customer_id, expires_at, earned_at)
      WHERE points_remaining > 0;
    CREATE INDEX ix_loy_lots_expiry ON ${APP}.loy_point_lots (expires_at)
      WHERE points_remaining > 0 AND expired_at IS NULL;
    CREATE INDEX ix_loy_lots_branch ON ${APP}.loy_point_lots (branch_id) WHERE points_remaining > 0;

    CREATE TABLE ${APP}.loy_lot_consumptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      lot_id uuid NOT NULL REFERENCES ${APP}.loy_point_lots(id),
      tx_id uuid NOT NULL REFERENCES ${APP}.loy_point_transactions(id),
      kind varchar(10) NOT NULL,
      points integer NOT NULL,
      restored_points integer NOT NULL DEFAULT 0,
      forfeited_points integer NOT NULL DEFAULT 0,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_loy_cons_kind CHECK (kind IN ('redeem','expire','cancel')),
      CONSTRAINT ck_loy_cons_points CHECK (
        points > 0 AND restored_points >= 0 AND forfeited_points >= 0
        AND restored_points + forfeited_points <= points
      )
    );
    CREATE INDEX ix_loy_cons_tx ON ${APP}.loy_lot_consumptions (tx_id);
    CREATE INDEX ix_loy_cons_lot ON ${APP}.loy_lot_consumptions (lot_id);

    /* identity checks at the till: wrong PIN / last-4 attempts per order */
    /* written on its own connection (it must survive the rollback of a refused redemption): no FK, no lock on the customer row */
    CREATE TABLE ${APP}.loy_redeem_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL,
      order_id uuid,
      branch_id uuid,
      success boolean NOT NULL,
      method varchar(10) NOT NULL,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_loy_attempt_method CHECK (method IN ('pin','phone_last4'))
    );
    CREATE INDEX ix_loy_attempts_order ON ${APP}.loy_redeem_attempts (order_id, customer_id, created_at);
    CREATE INDEX ix_loy_attempts_time ON ${APP}.loy_redeem_attempts (created_at);

    CREATE TABLE ${APP}.loy_pins (
      customer_id uuid PRIMARY KEY REFERENCES ${APP}.crm_customers(id),
      pin_hash varchar(255) NOT NULL,
      set_by uuid,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    /* manual adjustments; above the manager cap they wait for the owner */
    CREATE TABLE ${APP}.loy_adjustments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      points integer NOT NULL,
      reason text NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'pending',
      idempotency_key varchar(120) NOT NULL,
      requested_by uuid NOT NULL,
      requested_at timestamptz NOT NULL DEFAULT now(),
      decided_by uuid,
      decided_at timestamptz,
      decision_note text,
      tx_id uuid REFERENCES ${APP}.loy_point_transactions(id),
      CONSTRAINT ux_loy_adj_idem UNIQUE (idempotency_key),
      CONSTRAINT ck_loy_adj_status CHECK (status IN ('pending','applied','rejected')),
      CONSTRAINT ck_loy_adj_points CHECK (points <> 0)
    );
    CREATE INDEX ix_loy_adj_status ON ${APP}.loy_adjustments (status, requested_at);

    CREATE TABLE ${APP}.loy_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_type varchar(40) NOT NULL,
      entity_id varchar(64),
      event_type varchar(60) NOT NULL,
      before_value jsonb,
      after_value jsonb,
      actor_user_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_loy_audit_entity ON ${APP}.loy_audit (entity_type, created_at DESC);

    CREATE TABLE ${APP}.loy_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type varchar(40) NOT NULL,
      severity varchar(10) NOT NULL DEFAULT 'info',
      customer_id uuid,
      branch_id uuid,
      payload jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_loy_events_severity CHECK (severity IN ('info','warning','critical'))
    );
    CREATE INDEX ix_loy_events_type ON ${APP}.loy_events (event_type, created_at DESC);
    CREATE INDEX ix_loy_events_customer ON ${APP}.loy_events (customer_id, created_at DESC);

    /* ---------------------------- tiers / bonuses ---------------------- */

    CREATE TABLE ${APP}.loy_tier_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      tier_id uuid NOT NULL REFERENCES ${APP}.crm_vip_tiers(id),
      reason text NOT NULL,
      valid_until timestamptz,
      granted_by uuid NOT NULL,
      granted_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz,
      revoked_by uuid
    );
    CREATE INDEX ix_loy_tier_grants_customer ON ${APP}.loy_tier_grants (customer_id)
      WHERE revoked_at IS NULL;

    CREATE TABLE ${APP}.loy_bonus_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bonus_type varchar(20) NOT NULL,
      points integer NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_loy_bonus_type CHECK (
        bonus_type IN ('first_visit','birthday','profile_completion')
      ),
      CONSTRAINT ck_loy_bonus_points CHECK (points > 0)
    );
    CREATE UNIQUE INDEX ux_loy_bonus_rules_active
      ON ${APP}.loy_bonus_rules (bonus_type) WHERE is_active;

    CREATE TABLE ${APP}.loy_bonus_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rule_id uuid NOT NULL REFERENCES ${APP}.loy_bonus_rules(id),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      bonus_type varchar(20) NOT NULL,
      period_key varchar(20) NOT NULL,
      points integer NOT NULL,
      tx_id uuid REFERENCES ${APP}.loy_point_transactions(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_loy_bonus_once UNIQUE (customer_id, bonus_type, period_key)
    );

    /* ------------------------------ rewards ---------------------------- */

    CREATE TABLE ${APP}.loy_rewards (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      description varchar(500),
      points_cost integer NOT NULL,
      reward_type varchar(20) NOT NULL,
      menu_item_id uuid REFERENCES ${APP}.mnu_items(id),
      discount_value numeric(18,4),
      branch_ids uuid[],
      min_tier_id uuid REFERENCES ${APP}.crm_vip_tiers(id),
      valid_from date,
      valid_to date,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_loy_reward_cost CHECK (points_cost > 0),
      CONSTRAINT ck_loy_reward_type CHECK (
        reward_type IN ('menu_item','discount_amount','discount_percent')
      ),
      CONSTRAINT ck_loy_reward_shape CHECK (
        (reward_type = 'menu_item' AND menu_item_id IS NOT NULL)
        OR (reward_type IN ('discount_amount','discount_percent')
            AND discount_value IS NOT NULL AND discount_value > 0)
      ),
      CONSTRAINT ck_loy_reward_pct CHECK (
        reward_type <> 'discount_percent' OR discount_value <= 100
      ),
      CONSTRAINT ck_loy_reward_dates CHECK (
        valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to
      )
    );

    CREATE TABLE ${APP}.loy_reward_redemptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      reward_id uuid NOT NULL REFERENCES ${APP}.loy_rewards(id),
      customer_id uuid NOT NULL REFERENCES ${APP}.crm_customers(id),
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id),
      order_id uuid,
      points integer NOT NULL,
      status varchar(10) NOT NULL DEFAULT 'redeemed',
      tx_id uuid REFERENCES ${APP}.loy_point_transactions(id),
      restore_tx_id uuid REFERENCES ${APP}.loy_point_transactions(id),
      journal_entry_id uuid,
      restore_journal_entry_id uuid,
      idempotency_key varchar(120) NOT NULL,
      redeemed_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      cancelled_at timestamptz,
      cancelled_by uuid,
      CONSTRAINT ux_loy_reward_red_idem UNIQUE (idempotency_key),
      CONSTRAINT ck_loy_reward_red_status CHECK (status IN ('redeemed','cancelled'))
    );
    CREATE INDEX ix_loy_reward_red_customer ON ${APP}.loy_reward_redemptions (customer_id, created_at DESC);

    /* ----------------------------- gift cards -------------------------- */

    CREATE TABLE ${APP}.loy_gift_card_types (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(100) NOT NULL,
      face_value numeric(18,4),
      min_amount numeric(18,4) NOT NULL DEFAULT 1,
      max_amount numeric(18,4) NOT NULL DEFAULT 1000,
      validity_months integer NOT NULL DEFAULT 12,
      reloadable boolean NOT NULL DEFAULT false,
      pin_required boolean NOT NULL DEFAULT true,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz,
      CONSTRAINT ck_loy_gct_face CHECK (face_value IS NULL OR face_value > 0),
      CONSTRAINT ck_loy_gct_range CHECK (min_amount > 0 AND max_amount >= min_amount),
      CONSTRAINT ck_loy_gct_validity CHECK (validity_months BETWEEN 1 AND 120)
    );
    CREATE UNIQUE INDEX ux_loy_gct_name ON ${APP}.loy_gift_card_types (lower(name));

    CREATE TABLE ${APP}.loy_gift_card_batches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      batch_no varchar(30) NOT NULL,
      type_id uuid NOT NULL REFERENCES ${APP}.loy_gift_card_types(id),
      quantity integer NOT NULL,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      exported_at timestamptz,
      CONSTRAINT ux_loy_gcb_no UNIQUE (batch_no),
      CONSTRAINT ck_loy_gcb_qty CHECK (quantity BETWEEN 1 AND 5000)
    );

    CREATE TABLE ${APP}.loy_gift_cards (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      card_number varchar(16) NOT NULL,
      pin_hash varchar(255),
      type_id uuid NOT NULL REFERENCES ${APP}.loy_gift_card_types(id),
      batch_id uuid REFERENCES ${APP}.loy_gift_card_batches(id),
      status varchar(14) NOT NULL DEFAULT 'issued',
      blocked_prev_status varchar(14),
      balance numeric(18,4) NOT NULL DEFAULT 0,
      initial_amount numeric(18,4) NOT NULL DEFAULT 0,
      currency_code varchar(3) NOT NULL,
      issue_branch_id uuid REFERENCES ${APP}.branches(id),
      buyer_customer_id uuid REFERENCES ${APP}.crm_customers(id),
      recipient_customer_id uuid REFERENCES ${APP}.crm_customers(id),
      replaces_card_id uuid REFERENCES ${APP}.loy_gift_cards(id),
      is_promotional boolean NOT NULL DEFAULT false,
      issued_at timestamptz NOT NULL DEFAULT now(),
      activated_at timestamptz,
      expires_at timestamptz,
      failed_pin_count integer NOT NULL DEFAULT 0,
      first_failed_at timestamptz,
      locked_until timestamptz,
      created_by uuid,
      updated_at timestamptz,
      CONSTRAINT ux_loy_gc_number UNIQUE (card_number),
      CONSTRAINT ck_loy_gc_balance CHECK (balance >= 0),
      CONSTRAINT ck_loy_gc_status CHECK (
        status IN ('issued','active','partially_used','depleted','expired','voided','blocked')
      )
    );
    CREATE INDEX ix_loy_gc_status ON ${APP}.loy_gift_cards (status, expires_at);
    CREATE INDEX ix_loy_gc_batch ON ${APP}.loy_gift_cards (batch_id) WHERE batch_id IS NOT NULL;

    CREATE TABLE ${APP}.loy_gift_card_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      card_id uuid NOT NULL REFERENCES ${APP}.loy_gift_cards(id),
      tx_type varchar(14) NOT NULL,
      amount numeric(18,4) NOT NULL DEFAULT 0,
      balance_after numeric(18,4) NOT NULL,
      branch_id uuid REFERENCES ${APP}.branches(id),
      order_id uuid,
      payment_id uuid,
      method varchar(20),
      funding_branch_id uuid,
      idempotency_key varchar(120) NOT NULL,
      journal_entry_id uuid,
      reason text,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ux_loy_gct_idem UNIQUE (idempotency_key),
      CONSTRAINT ck_loy_gctx_type CHECK (
        tx_type IN ('issue','activate','redeem','reload','restore','void','block','unblock',
                    'expire','cash_refund','transfer_out','transfer_in')
      )
    );
    CREATE INDEX ix_loy_gctx_card ON ${APP}.loy_gift_card_transactions (card_id, created_at DESC);
    CREATE INDEX ix_loy_gctx_payment ON ${APP}.loy_gift_card_transactions (payment_id)
      WHERE payment_id IS NOT NULL;

    CREATE FUNCTION ${APP}.loy_gct_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'loy_gift_card_transactions is append-only';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_loy_gct_immutable
      BEFORE UPDATE OR DELETE ON ${APP}.loy_gift_card_transactions
      FOR EACH ROW EXECUTE FUNCTION ${APP}.loy_gct_immutable();
  `);

  await backfillAccounts(knex);
}

/* ------------------------- system accounts backfill ------------------------- */

interface NewGroup {
  code: string;
  name: string;
  level: 2 | 3;
  parent: string;
}

interface NewAccount {
  key: string;
  code: string;
  name: string;
  parent: string;
  normal?: 'debit' | 'credit';
}

/* groups are created when missing (44 · 4401 · 4499 · 5204) */
const GROUPS: NewGroup[] = [
  { code: '44', name: 'إيرادات الولاء', level: 2, parent: '4' },
  { code: '4401', name: 'إيرادات برنامج الولاء', level: 3, parent: '44' },
  { code: '4499', name: 'أخرى', level: 3, parent: '44' },
  { code: '5204', name: 'مكافآت الولاء', level: 3, parent: '52' },
];

const ACCOUNTS: NewAccount[] = [
  {
    key: 'loyalty_liability',
    code: '2104005',
    name: 'التزامات نقاط الولاء',
    parent: '2104',
  },
  {
    key: 'loyalty_redemption_discount',
    code: '4301004',
    name: 'خصم استبدال النقاط',
    parent: '4301',
    normal: 'debit',
  },
  {
    key: 'loyalty_expired_income',
    code: '4401005',
    name: 'إيرادات النقاط المنتهية',
    parent: '4401',
  },
  {
    key: 'loyalty_rewards_cost',
    code: '5204001',
    name: 'تكلفة مكافآت الولاء',
    parent: '5204',
  },
];

/* the «أخرى» level-4 account of the new income group */
const OTHER_ACCOUNT = { code: '4499001', name: 'أخرى', parent: '4499' };

interface ParentRow {
  id: string;
  account_type: string;
  normal_balance: string;
  statement: string;
  type_code: string;
}

async function findAccount(
  knex: Knex,
  bookId: string,
  code: string,
): Promise<ParentRow | undefined> {
  return knex('acc_accounts')
    .withSchema(APP)
    .select<ParentRow[]>(
      'id',
      'account_type',
      'normal_balance',
      'statement',
      'type_code',
    )
    .where({ book_branch_id: bookId, code })
    .first();
}

async function insertAccount(
  knex: Knex,
  bookId: string,
  parent: ParentRow,
  input: {
    code: string;
    name: string;
    level: number;
    postable: boolean;
    key: string | null;
    normal?: string;
    typeCode: string;
    isOther: boolean;
  },
): Promise<string> {
  const inserted = await knex('acc_accounts')
    .withSchema(APP)
    .insert({
      book_branch_id: bookId,
      code: input.code,
      name: input.name,
      names: JSON.stringify(namesForCode(input.code, input.name)),
      account_type: parent.account_type,
      normal_balance: input.normal ?? parent.normal_balance,
      statement: parent.statement,
      parent_account_id: parent.id,
      level: input.level,
      is_postable: input.postable,
      is_system: input.level < 4 || input.key !== null,
      system_key: input.key,
      type_code: input.typeCode,
      is_other: input.isOther,
      is_active: true,
    })
    .returning('id');

  return (inserted[0] as { id: string }).id;
}

async function backfillAccounts(knex: Knex): Promise<void> {
  /* auto / semi books only: a scratch chart is mapped by the accountant */
  const books = await knex('acc_books')
    .withSchema(APP)
    .select<{ branch_id: string }[]>('branch_id')
    .whereNot('mode', 'scratch');

  for (const book of books) {
    for (const group of GROUPS) {
      if (await findAccount(knex, book.branch_id, group.code)) continue;

      const parent = await findAccount(knex, book.branch_id, group.parent);

      if (!parent) continue;

      await insertAccount(knex, book.branch_id, parent, {
        code: group.code,
        name: group.name,
        level: group.level,
        postable: false,
        key: null,
        typeCode: group.code,
        isOther: group.code.endsWith(group.level === 2 ? '9' : '99'),
      });
    }

    for (const account of ACCOUNTS) {
      const mapped = await knex('acc_account_mappings')
        .withSchema(APP)
        .where({ book_branch_id: book.branch_id, mapping_key: account.key })
        .first<{ id: string } | undefined>();

      if (mapped) continue;

      const parent = await findAccount(knex, book.branch_id, account.parent);

      if (!parent) continue;

      const children = await knex('acc_accounts')
        .withSchema(APP)
        .select<{ code: string }[]>('code')
        .where('parent_account_id', parent.id);
      const taken = new Set(children.map((row) => row.code));
      let code = account.code;

      if (taken.has(code)) {
        code = '';

        for (let value = 1; value <= 498; value += 1) {
          const candidate = `${account.parent}${String(value).padStart(3, '0')}`;

          if (!taken.has(candidate)) {
            code = candidate;
            break;
          }
        }
      }

      if (!code) continue;

      const accountId = await insertAccount(knex, book.branch_id, parent, {
        code,
        name: account.name,
        level: 4,
        postable: true,
        key: account.key,
        normal: account.normal,
        typeCode: parent.type_code,
        isOther: false,
      });

      await knex('acc_account_mappings').withSchema(APP).insert({
        book_branch_id: book.branch_id,
        mapping_key: account.key,
        account_id: accountId,
      });
    }

    /* the new income group gets its «أخرى» account too */
    const otherParent = await findAccount(
      knex,
      book.branch_id,
      OTHER_ACCOUNT.parent,
    );

    if (
      otherParent &&
      !(await findAccount(knex, book.branch_id, OTHER_ACCOUNT.code))
    ) {
      await insertAccount(knex, book.branch_id, otherParent, {
        code: OTHER_ACCOUNT.code,
        name: OTHER_ACCOUNT.name,
        level: 4,
        postable: true,
        key: null,
        typeCode: otherParent.type_code,
        isOther: true,
      });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  const keys = ACCOUNTS.map((account) => account.key);
  const mapped = await knex('acc_account_mappings')
    .withSchema(APP)
    .select<{ account_id: string }[]>('account_id')
    .whereIn('mapping_key', keys);
  const accountIds = mapped.map((row) => row.account_id);

  /* accounts that were already used by an entry cannot be removed */
  const used: { account_id: string }[] =
    accountIds.length === 0
      ? []
      : await knex('acc_journal_lines')
          .withSchema(APP)
          .select<{ account_id: string }[]>('account_id')
          .whereIn('account_id', accountIds)
          .groupBy('account_id');
  const usedIds = new Set(used.map((row) => row.account_id));
  const removable = accountIds.filter((id) => !usedIds.has(id));

  if (removable.length > 0) {
    await knex('acc_account_mappings')
      .withSchema(APP)
      .whereIn('account_id', removable)
      .del();
    await knex('acc_accounts').withSchema(APP).whereIn('id', removable).del();
  }

  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_loy_gct_immutable ON ${APP}.loy_gift_card_transactions;
    DROP TABLE IF EXISTS ${APP}.loy_gift_card_transactions;
    DROP FUNCTION IF EXISTS ${APP}.loy_gct_immutable();
    DROP TABLE IF EXISTS ${APP}.loy_gift_cards;
    DROP TABLE IF EXISTS ${APP}.loy_gift_card_batches;
    DROP TABLE IF EXISTS ${APP}.loy_gift_card_types;
    DROP TABLE IF EXISTS ${APP}.loy_reward_redemptions;
    DROP TABLE IF EXISTS ${APP}.loy_rewards;
    DROP TABLE IF EXISTS ${APP}.loy_bonus_grants;
    DROP TABLE IF EXISTS ${APP}.loy_bonus_rules;
    DROP TABLE IF EXISTS ${APP}.loy_tier_grants;
    DROP TABLE IF EXISTS ${APP}.loy_events;
    DROP TABLE IF EXISTS ${APP}.loy_audit;
    DROP TABLE IF EXISTS ${APP}.loy_adjustments;
    DROP TABLE IF EXISTS ${APP}.loy_pins;
    DROP TABLE IF EXISTS ${APP}.loy_redeem_attempts;
    DROP TABLE IF EXISTS ${APP}.loy_lot_consumptions;
    DROP TABLE IF EXISTS ${APP}.loy_point_lots;
    DROP TABLE IF EXISTS ${APP}.loy_balances;
    DROP TRIGGER IF EXISTS trg_loy_tx_immutable ON ${APP}.loy_point_transactions;
    DROP TABLE IF EXISTS ${APP}.loy_point_transactions;
    DROP FUNCTION IF EXISTS ${APP}.loy_tx_immutable();
    DROP TABLE IF EXISTS ${APP}.loy_category_rates;
    DROP TABLE IF EXISTS ${APP}.loy_branch_programs;
    DROP TABLE IF EXISTS ${APP}.loy_settings_history;
    DROP TABLE IF EXISTS ${APP}.loy_settings;
    ALTER TABLE ${APP}.crm_vip_tiers
      DROP CONSTRAINT IF EXISTS ck_crm_vip_tiers_multiplier,
      DROP COLUMN IF EXISTS earn_multiplier;
    DROP INDEX IF EXISTS ${APP}.ix_crm_customers_loyalty;
    ALTER TABLE ${APP}.crm_customers
      DROP COLUMN IF EXISTS loyalty_enrolled,
      DROP COLUMN IF EXISTS loyalty_enrolled_at,
      DROP COLUMN IF EXISTS loyalty_enrolled_by,
      DROP COLUMN IF EXISTS loyalty_consent_channel,
      DROP COLUMN IF EXISTS loyalty_unenrolled_at;
  `);
}
